# 設置の手順

nd-factory を自分たちの AWS（Amazon のクラウド）に入れる・新しくする・設定を変えるときの手順である。どれも、パソコンのターミナル（コマンドを打つアプリ）で、設置のコマンド `npm run nd-setup` を使って行う。

コマンドは 2 回に分けて打つ。1 回目の `diff` で「何が変わるか」を見て、よければ 2 回目の `deploy` で実際に変える。

| 打つもの | すること | AWS の中身が変わるか |
| --- | --- | --- |
| `diff` | 変わる所の一覧と、次に使う「確認の値」を出して止まる | 変わらない |
| `deploy` | `diff` で見たとおりの中身を AWS に入れる | 変わる |

## どこから読むか

| したいこと | 読む所 |
| --- | --- |
| 自分の AWS に初めて入れる | [前提](#前提) を済ませ、[自分で設置する人](#自分で設置する人) へ |
| 入れてあるものを新しくする | [新しい版に更新する](#新しい版に更新する) |
| 会社などで運用し、変更が自動で AWS に入る環境を扱う | [運用する環境](#運用する環境) |
| 自分のドメイン名（例 `nd.example.com`）で開けるようにする | [フロントの独自のドメイン](#フロントの独自のドメイン) |
| 消した後に、もう一度入れる | [アプリのスタックを消した後に作り直す](#アプリのスタックを消した後に作り直す) |
| コマンドが途中で止まった | [終了コード](#終了コード) |

## この資料で使う言葉

| 言葉 | 意味 |
| --- | --- |
| フロント | 利用者がブラウザーで開く nd-factory のページ |
| スタック | AWS に作るもの一式を 1 つにまとめた単位。AWS のコンソール（ブラウザーで開く AWS の管理ページ）の「CloudFormation」に、この名前で並ぶ |
| アプリのスタック | nd-factory の本体。名前は `<prefix>-<environment>-app` |
| 資源 | スタックの中の 1 つ 1 つのもの（データベース・ファイルの置き場・プログラムなど） |
| 反映 | 用意した中身を AWS に実際に入れること。`deploy` が行う |
| 合成 | 反映する中身を、手元のパソコンで組み立てること。`diff` の中で自動で行う |
| 置き場 | 合成でできたファイルを入れる、手元のフォルダー。`diff` の `--out` で決める |
| 差分 | 今 AWS にあるものと、これから入れるものの違いの一覧 |
| 反映のパイプライン | GitHub の決まったブランチに変更が入ると、アプリのスタックを自動で反映する仕組み。使うかどうかは選べる。名前は `<prefix>-<environment>-pipeline` |
| 起点のブランチ | 反映のパイプラインが見張るブランチ（変更をためる枝。例 `main`） |
| ロググループ | プログラムの動いた記録（ログ）の入れ物。AWS のコンソールの「CloudWatch」にある |
| シークレット | パスワードなどを入れておく AWS の金庫（Secrets Manager）の 1 件。コマンドの表示では「秘密の器」と出る |
| 進行表の DB | nd-factory が作業の進み具合を入れるデータベース |

コマンドの中の `<` と `>` で囲んだ所は、`<` と `>` も含めて自分の値に置き換える。

| 書き方 | 入れる値 |
| --- | --- |
| `<prefix>`・`<environment>` | 設定のファイルの `prefix` と `environment` の値。`prefix` が `acme`、`environment` が `test` なら、`<prefix>-<environment>-app` は `acme-test-app` |
| `<profile>` | 下の [AWS に入るための profile を用意する](#aws-に入るための-profile-を用意する) で付けた名前 |
| `<リージョン>` | AWS の設置先の地域の記号（例 `us-west-2`） |
| `<アカウント>` | AWS のアカウントの 12 桁の番号 |

## 前提

次の順に用意する。コマンドは、断りが無ければ、手順 2 で取った `nd-factory` フォルダーのすぐ中（`package.json` が見える所。リポジトリの「最上位」と呼ぶ）で打つ。

### 道具と nd-factory を用意する

1. Git・Node.js 24・AWS CLI（バージョン 2）をパソコンに入れ、`git --version`・`node --version`・`aws --version` を打つ。どれもバージョンが出て、Node.js が `v24` で始まればよい
2. nd-factory を取る。履歴も使うため、ZIP でのダウンロードや `--depth` を付けた取り方はしない

   ```bash
   git clone https://github.com/devbasex/nd-factory.git
   ```

   `nd-factory` フォルダーができればよい。
3. そのフォルダーに入る。この後のコマンドは、ここで打つ

   ```bash
   cd nd-factory
   ```

4. 最新の Release（配布用に確かめた版）に切り替える。`main` の先頭は確かめる前の版なので使わない

   ```bash
   git checkout "$(curl -fsSL https://api.github.com/repos/devbasex/nd-factory/releases/latest | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).tag_name')"
   ```

5. 切り替わった版を見る。`2026.12.23-1010` のような日付の名前（タグ）が出ればよい

   ```bash
   git describe --tags
   ```

6. 必要な部品を入れる。エラー（`npm error`）が出ずに終わればよい。版を切り替えたときは、毎回打ち直す

   ```bash
   npm ci
   ```

### AWS に入るための profile を用意する

profile は、「どの AWS アカウントに、だれとして入るか」に名前を付けて、パソコンに保存した設定である。すでに設置先のアカウントに入れる profile があれば、手順 2 から行う。

1. profile を作る。会社の AWS にサインイン用のページ（IAM Identity Center）があれば上、アクセスキー（AWS の管理者から受け取る 2 つの文字列）を使うなら下を打ち、聞かれたことに答える。リージョン（`region`）を聞かれたら、設置先の地域を入れる

   ```bash
   aws configure sso --profile <profile>
   ```

   ```bash
   aws configure --profile <profile>
   ```

2. 設置先のアカウントに入れるかを見る。`Account` に設置先の 12 桁の番号が出ればよい。期限切れと出たら、`aws sso login --profile <profile>` を打ってからやり直す

   ```bash
   aws sts get-caller-identity --profile <profile>
   ```

3. 設置先の地域を見る。`us-west-2` のような値が出ればよい。何も出なければ `aws configure set region <リージョン> --profile <profile>` で入れる

   ```bash
   aws configure get region --profile <profile>
   ```

4. 別の地域の指定が残っていると、そちらが優先されて違う所に入る。ターミナルを開くたびに、次を打って消しておく。何も出なければよい

   ```bash
   unset AWS_REGION
   ```

profile には、設置先に資源を作れる権限が要る。自分のアカウントなら管理者の権限を持つ profile を使う。会社のアカウントなら、AWS の管理者に「CDK での設置に使う」と伝えて権限をもらう。

### 設定のファイルを用意する

設置ごとに違う値（名前の頭・知らせの宛先など）を書くファイルである。[見本](settings.md#見本) を写し、[キーの説明](settings.md#キー) を見て自分の値に直す。nd-factory のフォルダーの外（例 `~/.config/nd-factory/<environment>.json`）に置く。自分で設置する人が初めに要るのは `prefix`・`environment`・`login` で、`pipeline` は反映のパイプラインを使うときだけ書く。

### bootstrap を用意する

bootstrap（ブートストラップ）は、AWS のアカウントと地域ごとに 1 度だけ行う下準備である。設置に使うファイルの置き場や権限が作られる。qualifier（クオリファイアー）は、下準備を見分ける 10 文字までの印で、ここで使うのは標準の印（`hnb659fds`）のものである。何も指定しなければこの印になるので、覚えたり入力したりしなくてよい。

用意ができているか、版が足りるかは `diff` が自動で調べる。先に自分で調べなくてよい。`diff` が「bootstrap の版が足りない: 求める版 …・今の版 …」と出して止まったら（「今の版 無し」は、まだ 1 度も行っていないという意味）、次を行う。

1. 運用する環境では、[リリース承認ゲート](#リリース承認ゲートで承認をもらう) で承認をもらう。ほかのサービスと同じ下準備を使っていることがあるためである。示すのは、`diff` が出した求める版・今の版と、下のコマンドである。自分で設置する人は、とばす
2. 下準備のコマンドを打つ。アカウントと地域は、`diff` が出した行のとおりに入れる。最後に `bootstrapped` と出ればよい

   ```bash
   npx cdk bootstrap aws://<アカウント>/<リージョン> --profile <profile>
   ```

3. `diff` を打ち直す。同じ行が出なければよい

反映のパイプラインを使う設置には、これとは別に「アプリ専用の bootstrap」が要る。詳しくは [アプリ専用の bootstrap](#アプリ専用の-bootstrap) にある。

## 新しい版に更新する

自分で設置した人が、入れてある nd-factory を新しくする手順である。**Release は飛ばさず、古い順に 1 つずつ入れる。** 飛ばすと、データを新しい形に移す前に、古い形が使えなくなることがある。

1. 最上位で、新しい Release の一覧を取る

   ```bash
   git fetch --tags
   ```

2. 今の版を見る。前に入れたときから切り替えていなければ、出た名前が今 AWS に入っている版である

   ```bash
   git describe --tags
   ```

3. Release を古い順に並べる。手順 2 の名前の 1 つ下が、次に入れる版である。1 つ下が無ければ、最新なので更新は要らない

   ```bash
   git tag --list '20*' | sort
   ```

4. 次に入れる版に切り替える

   ```bash
   git checkout <次に入れる版の名前>
   ```

5. 部品を入れ直す。省くと、前の版の部品のまま動く

   ```bash
   npm ci
   ```

6. [反映の前にすること](#反映の前にすること)・[diff](#diff-差分と確認の値を出す)・[deploy](#deploy-差分のとおりに反映する) を順に行う
7. まだ新しい版があれば、手順 3 から繰り返す

## 使い方の場面

### 自分で設置する人

初めて入れるときの、全体の順である。

1. 反映のパイプラインを使うかを決める。迷ったら使わない。後から足せる

   | 使うか | 当てはまる人 | すること |
   | --- | --- | --- |
   | 使わない | 自分がコマンドを打ったときだけ反映できればよい人 | 設定のファイルに `pipeline` を書かず、手順 2 へ進む |
   | 使う | GitHub に変更が入るたびに自動で反映したい人。または、登録した PC が「本物の nd-factory からの返事か」を確かめる仕組み（応答の署名）を使いたい人 | 設定のファイルに `pipeline` を書き、**手順 2 より先に** [アプリ専用の bootstrap](#アプリ専用の-bootstrap) を行う。すでにパイプラインを使っている人が新しい版にするときも、先に行う |

   使わなくても、PC の登録と作業の実行はできる。
2. 設定のファイルに `"login": { "google": {} }` と書く。`client_id` はまだ書かない
3. [diff](#diff-差分と確認の値を出す) を打ち、差分を見る
4. 出た「確認の値」を手元に控える。ターミナルにしか出ない。後で作り直すときに、どのアカウントのどの地域に入れたかを知る手がかりになる
5. [deploy](#deploy-差分のとおりに反映する) を打つ。フロントを開くと「サインインの設定を待っています」と出ればよい
6. [Google の OAuth クライアント](idp-and-apps.md#google-の-oauth-クライアント) の順で、Google でサインインするための登録を作り、値をシークレットに入れる
7. 設定のファイルに `client_id` を書く
8. `diff` と `deploy` をもう一度打つ。フロントを開いて、Google でサインインできればよい
9. nd-factory を運営する人が、最初にサインインする。設定に「SaaS 管理」が出ればよい。出ないときは [SaaS オーナーの手順](saas-owner.md) を見る

### 運用する環境

会社などで運用し、アプリのスタックを反映のパイプラインが自動で反映する環境の手順である。人が設置のコマンドで反映するのは、**パイプラインのスタックだけ** である。アプリのスタックに設置のコマンドを使わない。

設定の値を変えるときは、自動の反映を一時止める操作も要る。[運用する環境で設定を変える](settings.md#運用する環境で設定を変える) の順で行い、ここでは [反映の前にすること](#反映の前にすること)・差分の見方・`deploy` の後の見方だけを読む。

1. 反映してよい状態かを、次の 3 つで確かめる。3 つとも合格するまで先へ進まない。毎回確かめ直し、前の結果を使い回さない

   | 確かめること | 合格の状態 | 確かめ方 |
   | --- | --- | --- |
   | 起点のブランチの守り | 変更は Pull Request（変更の申し込み）からだけ入り、1 人以上の承認が要る。後から中身が変わると承認が取り消される。だれも素通りできず、上書きと削除もできない。この決まりを変えられるのが、持ち主の認めた人だけである | [起点のブランチの保護](pipeline-approval.md#起点のブランチの保護)・[保護を編集できる主体](pipeline-approval.md#保護を編集できる主体) |
   | すでに入っている変更 | 持ち主が信頼すると決めた時点から今の先頭まで、すべての変更が、承認された Pull Request から入っている | [先端に既に入っている変更](pipeline-approval.md#先端に既に入っている変更) |
   | 反映と設定を動かせる人 | AI が使うアカウントが、反映を始めることも、保存された設定を書き換えることもできない | [反映を再開する操作](pipeline-approval.md#aws-の側から反映を再開する操作と直に動かす操作)・[設定を書ける主体](pipeline-approval.md#書ける主体の確認) |

   nd-factory の開発元の検証環境だけは、合格の状態が違う。[検証環境で外す条件](pipeline-approval.md#このリポジトリの検証環境で外す条件) に従う。1 つでも合格しないか、確かめられないときは、持ち主に知らせて止める。
2. 初めて設置するとき、または今回の版でアプリ専用の bootstrap も新しくするときは、[アプリ専用の bootstrap](#アプリ専用の-bootstrap) を行う。ほかのときは、とばす
3. アプリのスタックの反映が済んでいることを確かめる。初めての設置では、とばす
   1. パイプラインの最後の実行を見る

      ```bash
      aws codepipeline list-pipeline-executions --pipeline-name <prefix>-<environment>-pipeline --max-items 1 --query 'pipelineExecutionSummaries[0].[status,startTime,sourceRevisions[0].revisionId]' --output text --profile <profile> --region <リージョン>
      ```

      初めに `Succeeded` と出ればよい。`InProgress` なら、終わるまで待って打ち直す。`Failed` なら、[失敗したとき](pipeline-approval.md#失敗したとき) の順で直す。
   2. 今回の版が入ったかを見る。最後に出た長い英数字を入れて打つ。「入っている」と出ればよい。出なければ、今回の版の反映が始まって終わるのを待つ

      ```bash
      git fetch origin && git merge-base --is-ancestor HEAD <最後に出た長い英数字> && echo 入っている
      ```

   3. アプリのスタックの状態を見る。`UPDATE_COMPLETE` か `CREATE_COMPLETE` ならよい

      ```bash
      aws cloudformation describe-stacks --stack-name <prefix>-<environment>-app --query 'Stacks[0].StackStatus' --output text --profile <profile> --region <リージョン>
      ```

   先にパイプラインのスタックを反映すると、古い版のプログラムが、期限の無いロググループをまた作ることがある。ただし、アプリの反映が「権限が足りない」「方針の本文が違う」で止まっているときは、手順 2 とパイプラインのスタックの反映が先に要る。そのときは手順 4 へ進み、アプリの反映が済んでから、手順 7 の `deploy` を同じ値でもう一度打つ。
4. [反映の前にすること](#反映の前にすること) を行う
5. パイプラインのスタックだけの差分を出す

   ```bash
   npm run nd-setup -- diff --profile <profile> --settings <設定のファイル> --out cdk.out/pipeline --stack pipeline
   ```

6. 差分を [見て](#差分を見て進んでよいかを決める)、[リリース承認ゲート](#リリース承認ゲートで承認をもらう) で承認をもらう
7. 承認の後で、[deploy](#deploy-差分のとおりに反映する) を打つ。使った確認の値は、承認の記録と一緒に残す
8. 初めての設置では、[接続を有効にする](pipeline-approval.md#接続を有効にする) の順で GitHub とつなぐ。その後の順は [順序のまとめ](pipeline-approval.md#順序のまとめ) の 5 から見る

#### リリース承認ゲートで承認をもらう

リリース承認ゲートは、「環境の持ち主（その環境に責任を持つ人）が中身を読み、進めてよいと答えるまで、先へ進まない」という決まりである。専用のページや申し込みの書類は無い。自動の承認では代えられない。

1. 持ち主に見せるものをそろえる: 何を何のために変えるか・差分・消えるものや作り直されるものの有無・これから打つコマンド
2. 持ち主に頼む。作業を AI に任せているなら、AI が会話の中で持ち主に聞き、持ち主はそこで答える。自分で作業しているなら、ふだんの連絡手段（チャットやメール）で持ち主に直に頼む。持ち主がだれか分からなければ、この環境の作業を頼んだ人に聞く
3. 「進めてよい」という返事を待つ。返事が来るまで `deploy` や bootstrap のコマンドを打たない。却下されたら、理由のとおりに直して `diff` からやり直す
4. だれが・いつ・何を承認したかを、運用の記録（見られる人を限った記録）に残す

### アプリ専用の bootstrap

[前提](#bootstrap-を用意する) の bootstrap とは別の下準備である。前提のものは、人が設置のコマンドを打つときに使う。こちらは、反映のパイプラインがアプリのスタックを反映するときに使い、できることをその設置の分だけに限る。反映のパイプラインを使う設置には、**両方** が要る。使わない設置には、こちらは要らない。

すでに動いている環境を初めて切り替えるときは、下の前に [既にある環境の切り替えの順序](pipeline-approval.md#既にある環境の切り替えの順序) を読み、そちらの順に従う。

1. ほかの設置とぶつからないかを調べる。「qualifier … は使える」と出ればよい。出なければ、先へ進まず、出た文を持ち主に見せる

   ```bash
   npm run app-bootstrap -- check --profile <profile> --settings <設定のファイル>
   ```

2. 下準備の内容を書いたファイルを作る。`--out` には、nd-factory のフォルダーの外の、まだ無いファイルの名前を入れる（例 `~/nd-app-bootstrap-1.yaml`）。「テンプレートを書いた」と、`npx cdk bootstrap` で始まるコマンドが出ればよい。この時点では AWS は変わらない

   ```bash
   npm run app-bootstrap -- template --profile <profile> --settings <設定のファイル> --out <新しいファイル>
   ```

3. 運用する環境では、出たコマンドと作られたファイルを持ち主に見せ、[リリース承認ゲート](#リリース承認ゲートで承認をもらう) で承認をもらう
4. 手順 2 で出た `npx cdk bootstrap` のコマンドを、省かずに全部写して打つ。日をあけたときは、先に手順 1 を打ち直す。最後に `bootstrapped` と出ればよい
5. すでにパイプラインのスタックがあれば、続けて `--stack pipeline` を付けた `diff` と `deploy` を行う（[運用する環境](#運用する環境) の 5〜7）。片方だけを新しくすると、次の自動の反映が止まる

## 反映の前にすること

`deploy` は、反映の後に、期限の無い古いロググループに「30 日で消す」という期限を自動で付ける。**そのとき、30 日より前のログは消えて戻らない。** 残したいログがあるかを、`deploy` の前に確かめる。初めての設置では、古いログが無いので、とばす。

1. 期限の無いロググループを並べる。2 つとも打つ

   ```bash
   aws logs describe-log-groups --log-group-name-prefix /aws/lambda/<prefix>-<environment>- --query 'logGroups[?retentionInDays==`null`].logGroupName' --output text --profile <profile> --region <リージョン>
   ```

   ```bash
   aws logs describe-log-groups --log-group-name-prefix /aws/codebuild/<prefix>-<environment>- --query 'logGroups[?retentionInDays==`null`].logGroupName' --output text --profile <profile> --region <リージョン>
   ```

   名前が 1 つも出なければ、することは無い。
2. 名前が出たら、30 日より前のログを残したいかを決める。残さなくてよければ、することは無い。残したければ、ロググループごとに、次のどちらかを行う
   - **AWS に置いたまま残す（勧める）**: 30 日より長い期限を付ける。`deploy` は、すでに期限のあるものを変えない。下の例は 365 日で、`731`（2 年）や `1827`（5 年）も選べる。何も出ずに終わればよい

     ```bash
     aws logs put-retention-policy --log-group-name <ロググループの名前> --retention-in-days 365 --profile <profile> --region <リージョン>
     ```

   - **手元に写しを取る**: ログをファイルに書き出す。量が多いと時間がかかる。終わったらファイルを開き、残したい日のログがあることを見る。個人の情報が入っていることがあるので、人に見える所に置かない

     ```bash
     aws logs filter-log-events --log-group-name <ロググループの名前> --output json --profile <profile> --region <リージョン> > log-backup.json
     ```

3. 長い期限を付けたときは、手順 1 を打ち直す。そのロググループの名前が出なければよい

## diff: 差分と確認の値を出す

最上位で打つ。

```bash
npm run nd-setup -- diff --profile <profile> --settings <設定のファイル> --out <置き場>
```

| 書く所 | 必ず要るか | 入れるもの |
| --- | --- | --- |
| `--profile` | 要る | 用意した profile の名前 |
| `--settings` | 要る | 設定のファイルの場所 |
| `--out` | 要る | 合成したファイルの置き場。例 `cdk.out/test`。無ければ作られる。**前の中身は消える** ので、ほかのファイルがあるフォルダーを指さない |
| `--stack app`・`--stack pipeline` | 要らない | 片方のスタックだけにするときに付ける。`app` がアプリのスタック、`pipeline` がパイプラインのスタック。付けなければ、設定のファイルに書いたすべて |

終わると、次が順に出る。途中で止まったら [終了コード](#終了コード) を見る。

| 出るもの | 使い方 |
| --- | --- |
| 差分 | 下の「差分を見て、進んでよいかを決める」で読む |
| 作る資源の名前 | 名前の頭が、自分の `<prefix>-<environment>` になっていることを見る |
| Google のクライアントに登録する戻り先の URL | Google でサインインした人を、サインインの後に nd-factory へ送り返すための URL。Google の管理ページの「承認済みのリダイレクト URI」に登録する。登録のしかたは [Google の OAuth クライアント](idp-and-apps.md#google-の-oauth-クライアント) にある。`--stack pipeline` だけのときは出ない |
| 確認の値 | `deploy` に渡す |
| 差分を承認した後に打つ | 次に打つ `deploy` のコマンド。確認の値も入っているので、そのまま写せる |
| 足りない設定 | 下の [足りない設定](#足りない設定) で読む |

### 差分を見て、進んでよいかを決める

差分は、`Stack <スタックの名前>` ごとに分かれて出る。`Resources` の下の、行の頭の印と、行の中の言葉を見る。`There were no differences` は「変わる所は無い」という意味である。

| 印・言葉 | 意味 |
| --- | --- |
| `[+]` | 新しく作る |
| `[~]` | 今あるものを変える |
| `[-]` | 外す。`destroy` とあれば消える。`orphan` とあれば、スタックから外れるが AWS には残る |
| `replace`・`requires replacement` | 作り直す（今のものを消して、新しく作る） |
| `may be replaced`・`may cause replacement` | 作り直すことがある |

次の表に、行の種類の名前（`AWS::` で始まる）を合わせて決める。

| 差分 | 進んでよいか |
| --- | --- |
| 初めての設置で、すべて `[+]` | 進む |
| `[+]` と `[~]` だけで、作り直しの言葉が無い | 進む |
| 自分で消すと決めたもの（例: 独自のドメインをやめた）の `[-]` だけがある | 進む |
| プログラムと権限（`AWS::Lambda::`・`AWS::IAM::`）の `[-]` か作り直し | 版を新しくしたときは普通に出る。進む。設定を変えただけなのに出たら止める |
| データを持つもの（`AWS::DynamoDB::`・`AWS::RDS::`・`AWS::S3::Bucket`・`AWS::Cognito::UserPool`・`AWS::SecretsManager::Secret`・`AWS::KMS::Key`）の `[-]` か作り直し | **止める**。データ・利用者・パスワードを失うことがある |
| 思い当たらないスタックの名前や、自分の `<prefix>-<environment>` でない名前がある | **止める**。profile か設定のファイルを取り違えている |
| どれに当たるか分からない | 止める |

止めるときは `deploy` を打たない。打たなければ AWS は変わらない。運用する環境では持ち主に差分を見せ、自分で設置する人は [不具合を知らせる](#不具合を知らせる) の先で聞く。

## 足りない設定

`diff` の最後に出る「足りない設定」は、まだ済んでいない設定の一覧である。無ければ「足りない設定: 無し」と出る。出ていても `diff` は成功していて、`deploy` も打てる。ただし、**次の 2 つは `deploy` の前に片付ける。** そのまま `deploy` を打つと、反映が途中で失敗する。

- 「`Fn::GetAZs` が返す AZ が … つで、反映がネットワークを作れずに止まる」
- 「`Fn::GetAZs` が返す AZ の数を確かめられない」（足りるかどうかが分からないため）

ほかの行は、後で直してもよい。直すまでは、右の欄のことが使えない。

| 行の初め | 直すまでどうなるか | 直し方 |
| --- | --- | --- |
| Google のクライアントの ID が無い | だれもサインインできない。初めての設置では、必ず 1 度出る | [Google の OAuth クライアント](idp-and-apps.md#google-の-oauth-クライアント) の順で作り、設定のファイルに `client_id` を書いて `diff` と `deploy` を打ち直す |
| GitHub の OAuth App の client ID が無い | GitHub でサインインできない | [GitHub の OAuth App](idp-and-apps.md#github-の-oauth-app) の順で作る |
| リポジトリの GitHub App の設定が無い | nd-factory でプロジェクトを作れない | [GitHub App](idp-and-apps.md#github-app) の順で作る |
| Web Push の公開鍵が無い | スマートフォンやパソコンへ通知を送れない | [Web Push](settings.md#web-push) の順で作る |
| 運用の知らせの宛先が空 | 使いすぎなどの知らせがどこにも届かない | 設定のファイルの `ops.notify_emails` にメールアドレスを書き、`diff` と `deploy` を打ち直す |
| コスト配分タグ … が有効でない・有効かを確かめられない | 使った金額が 0 円のまま数えられ、使いすぎの知らせが届かない | 下の「コスト配分タグの行が出たとき」 |
| 利用者が居るのに、導入の時の移行が済んでいない | 「SaaS 管理」がだれにも出ない | アプリのスタックの反映の後に自動で済む。反映から 1 時間たっても出るなら [流れていないとき](saas-owner.md#流れていないとき) |
| … を確かめられない（英字の名前: 文） | その項目が足りているかが分からない | 下の「『確かめられない』と出たとき」 |

### AZ の行が出たとき

AZ（アベイラビリティーゾーン）は、1 つの地域の中で分かれた AWS の建物の区分である。nd-factory のデータベースは、2 つの AZ に場所を取る。VPC は AWS の中の自分専用のネットワーク、サブネットはその中を AZ ごとに区切ったものである。AWS が初めから用意した「既定の VPC」の中の「既定のサブネット」が 1 つの AZ にしか無いと、nd-factory が使える AZ も 1 つと数えられる（`Fn::GetAZs` は、使える AZ を数える AWS の働きの名前）。

**既定のサブネットを足す直し方を勧める。** 今あるものに影響が無く、費用もかからない。

1. 既定のサブネットが今ある AZ を見る。`us-west-2a` のような名前が出る

   ```bash
   aws ec2 describe-subnets --filters Name=default-for-az,Values=true --query 'Subnets[].AvailabilityZone' --output text --profile <profile> --region <リージョン>
   ```

2. 使える AZ をすべて見る

   ```bash
   aws ec2 describe-availability-zones --filters Name=state,Values=available Name=zone-type,Values=availability-zone --query 'AvailabilityZones[].ZoneName' --output text --profile <profile> --region <リージョン>
   ```

3. 手順 2 にあって手順 1 に無い AZ を 1 つ選び、既定のサブネットを作る。`SubnetId` を含む結果が出ればよい

   ```bash
   aws ec2 create-default-subnet --availability-zone <選んだ AZ> --profile <profile> --region <リージョン>
   ```

4. `diff` を打ち直す。AZ の行が消えればよい

表示には「既定のサブネットをすべて消す」という直し方も出るが、勧めない。すべて消すと AZ は足りると数えられるが、同じ地域で、ネットワークを指定せずにサーバーなどを作っているほかの作業が失敗するようになる。だれも既定の VPC を使っていないと言い切れるときだけ選ぶ。

「数を確かめられない」と出たときは、[権限](#欄を作るために要る権限) を足して `diff` を打ち直す。

### コスト配分タグの行が出たとき

コスト配分タグは、AWS の料金を設置ごとに分けて数えるための目印である。nd-factory は `app-prefix` と `app-env` の 2 つを使う。AWS のコンソールの「請求とコスト管理」の「コスト配分タグ」で有効にすると、料金が数えられ始める。自分に出た行を、次の表で探す。

| 出た行 | すること |
| --- | --- |
| 「一覧にまだ出ていない」とあり、まだ 1 度も `deploy` していない | まず `deploy` を打つ。24 時間待ってから `diff` を打ち直し、出た行をこの表で探し直す |
| 「一覧にまだ出ていない」とあり、`deploy` は済んでいる | 待つだけでよい。`deploy` を打ち直さない。最大 24 時間たってから `diff` を打ち直す |
| 「一覧にまだ出ていない」とは無く、「有効にする先: このアカウント」とある | 「コスト配分タグ」のページで、行に出たタグを選んで「有効化」を押す |
| 「一覧にまだ出ていない」とは無く、「有効にする先: 組織の管理のアカウント …」とある | 会社の AWS をまとめて管理する人に、その番号のアカウントで有効にしてもらう。自分のアカウントではできない |
| 「有効かを確かめられない」とある | 行の「次の操作」のとおりにする。権限と出たら [権限](#欄を作るために要る権限) を足す。「頼む」と出たら、会社の AWS をまとめて管理する人に頼む |
| 頼む相手がいないなど、有効にできない | 設定のファイルの `budget.scope` を `account` にし、`diff` と `deploy` を打ち直す。このアカウントの料金の全部を数えるようになり、行は出なくなる |

有効にした後に `diff` を打ち直し、行が消えればよい。

### 「確かめられない」と出たとき

かっこの中の英字で、原因を見分ける。直したら `diff` を打ち直す。

| かっこの中 | 原因 | すること |
| --- | --- | --- |
| `AccessDenied`・`Unauthorized`・`not authorized` を含む | 権限が足りない | [権限](#欄を作るために要る権限) を足す |
| `Expired`・`Credentials`・`Token` を含む | サインインの期限切れ | `aws sso login --profile <profile>` などで入り直す |
| `Timeout`・`ENOTFOUND`・`ECONN`・`Network` を含む | 通信の失敗 | ネットワークのつながりを見て、少し待つ |
| `TypeError`・`ReferenceError`・`RangeError` | nd-factory の不具合 | 打ち直しても直らない。[不具合を知らせる](#不具合を知らせる) |
| どれにも当たらない | 分からない | 1 度打ち直す。同じ行が出たら [不具合を知らせる](#不具合を知らせる) |

ほかの項目の確認は続いているので、ほかの行はそのまま使える。

### 欄を作るために要る権限

`diff` に渡す profile に、次の読み取りの権限が要る。コマンドの表示で「許し」や「許した profile」とあるのは、この表の権限のことである。無くても `diff` は止まらず、その行が「確かめられない」になる。

| 権限 | 見るもの |
| --- | --- |
| `ce:ListCostAllocationTags` | コスト配分タグが有効か |
| `organizations:DescribeOrganization` | 会社でまとめて管理された AWS アカウントか |
| `ec2:DescribeSubnets`・`ec2:DescribeAvailabilityZones` | 使える AZ の数 |
| `dynamodb:GetItem`（`<prefix>-<environment>-db-saas`） | SaaS オーナーを決め終えたか |
| `dynamodb:Scan`（`<prefix>-<environment>-db-users`） | 利用者が居るか |

`deploy` の後にロググループへ期限を付けるには、`logs:DescribeLogGroups` と `logs:PutRetentionPolicy` の権限も要る。

権限の足し方は次のとおり。管理者の権限を持つ profile なら、足さなくてよい。

1. 自分がだれとして AWS に入っているかを見る。`Arn` の行を控える

   ```bash
   aws sts get-caller-identity --profile <profile>
   ```

2. AWS の管理者に、`Arn` の行と、足りない権限の名前を伝えて頼む。自分が管理者なら、AWS のコンソールの「IAM」で、そのユーザーかロールを開き、「許可を追加」から足す。IAM Identity Center で入っているなら、使っている「許可セット」に足す
3. 失敗したコマンドを打ち直す。権限の行が出なければよい

### 不具合を知らせる

nd-factory の [Issues のページ](https://github.com/devbasex/nd-factory/issues) で「New issue」を押し、打ったコマンド・出た行・今の版（`git describe --tags` で出る名前）を書いて送る。だれでも読めるページなので、アカウントの番号・メールアドレス・ドメイン名・パスワードは、伏せてから貼る。運用する環境では、環境の持ち主にも伝える。

## 確認の値

`diff` で見たものと同じ中身だけを反映するための、合い言葉である。`3f2a9c0d1b7e:123456789012:us-west-2:app,pipeline` のように、4 つの部分が `:` でつながる。

| 順 | 中身 |
| --- | --- |
| 1 つ目 | 置き場の中身から計算した印（要約値の先頭の 12 文字） |
| 2 つ目 | アカウント |
| 3 つ目 | リージョン |
| 4 つ目 | 反映するスタック |

自分で計算する必要は無い。`diff` が出したものを写すだけでよい。次のときは値が合わなくなり、`deploy` は何も変えずに止まる（終了コード 7）。`diff` からやり直す。

- 置き場のファイルを変えた・足した・消した
- `diff` と違うアカウントか地域の profile を渡した
- 同じ置き場で、もう一度 `diff` を打った。後の `diff` の値だけが使える

## deploy: 差分のとおりに反映する

[差分を見て](#差分を見て進んでよいかを決める) 進んでよいと決めた後に行う。運用する環境では、承認をもらった後に行う。

1. `diff` の最後に出た「差分を承認した後に打つ」のコマンドを、最上位で打つ。形は次のとおり

   ```bash
   npm run nd-setup -- deploy --profile <profile> --assembly <diff の --out に渡した置き場> --confirm <確認の値>
   ```

2. 終わるまで待つ。初めての設置では数十分かかることがある。途中でターミナルを閉じない
3. 出た文を見る。次の表のとおりなら正常である

   | 見る所 | 正常 |
   | --- | --- |
   | 「反映した: 」 | スタックの名前と一緒に出る |
   | 「期限の無いロググループに 30 日の期限を付けた: 」 | 期限の無いロググループがあったときに、期限を付けたロググループの名前と一緒に出る。[反映の前にすること](#反映の前にすること) の手順 1 で名前が 1 つも残っていなければ、この行は出なくてよい |
   | 「期限の無いロググループに期限を付けられない」 | **出ない**。出たら、下の手順を行う |

「反映が失敗した」と出たら、AWS は自動で前の状態に戻る。上に出たエラーの文の原因を直し、`diff` からやり直す。

### 「期限を付けられない」と出たとき

反映は済んでいて、nd-factory は新しくなっている。古いログの期限だけが付いていない。

1. 行の中の英字の名前で、[「確かめられない」と出たとき](#確かめられないと出たとき) の表から原因を探して直す。多いのは権限の不足で、`logs:DescribeLogGroups` と `logs:PutRetentionPolicy` を [足す](#欄を作るために要る権限)
2. 前と **同じ置き場・同じ確認の値** で、`deploy` をもう一度打つ。`diff` は打たない。打つと確認の値が変わる
3. 「期限の無いロググループに 30 日の期限を付けた: 」と名前が出て、「期限を付けられない」が出なければよい
4. [反映の前にすること](#反映の前にすること) の手順 1 をもう一度打つ。名前が 1 つも出なければ、すべてに期限が付いている

## 進行表の DB の設定

### 進行表の DB のログと監査の設定

ふだんは、することは無い。必要な設定は nd-factory が自動で入れる。読むのは、AWS のコンソールの「RDS」で、進行表の DB の「クラスターのパラメータグループ」（データベースの細かい設定をまとめたもの）を自分で変えるときと、pgAudit（だれが何をしたかを記録する追加の機能）を使うときだけである。

次の値を守る。外れると、パスワードに関わる値がログに残るおそれがあるため、nd-factory はプロジェクト用のデータベースの準備と、パスワードの変更を途中で止める。

| 設定の名前 | 守る値 | だれが入れるか |
| --- | --- | --- |
| `log_parameter_max_length` | `0` | nd-factory。変えない |
| `log_parameter_max_length_on_error` | `0` | nd-factory。変えない |
| `rds.restrict_password_commands` | `1` | nd-factory。変えない |
| `pgaudit.log_parameter` | 書かないか `off` | pgAudit を使う人 |
| `pgaudit.log` | 書かないか、`role` と `all` を含めない（`all, -role` はよい） | pgAudit を使う人 |

止まったときは、値を表のとおりに戻す。

### 進行表の DB のパスワードの変更の禁止

次のどちらかに当てはまる環境を扱う人が、1 度だけ行う作業である。初めての設置では、することは無い。

- `rds.restrict_password_commands` の設定がまだ無かった古い版で設置し、その後に新しい版を反映した
- 進行表の DB の「クラスターのパラメータグループ」を、だれかが手で変えた

この設定は、プロジェクトごとのデータベースの利用者が、自分でパスワードを変えられないようにする。反映しただけでは効かず、データベースを再起動して初めて効く。再起動は自動では行われない。当てはまるか分からなければ、手順 1〜3 と 6 だけを行う。`on` と出れば、することは無い。

**終わるまで、プロジェクトのデータベースのパスワードの変更を始めない。** 始めても途中で止まる。

1. 新しい版の反映が済んでいることを確かめる。`UPDATE_COMPLETE` か `CREATE_COMPLETE` ならよい

   ```bash
   aws cloudformation describe-stacks --stack-name <prefix>-<environment>-app --query 'Stacks[0].StackStatus' --output text --profile <profile> --region <リージョン>
   ```

2. データベースの本体（インスタンス）の名前と、設定の状態を見る

   ```bash
   aws rds describe-db-clusters --db-cluster-identifier <prefix>-<environment>-progress-db --query 'DBClusters[0].DBClusterMembers[?IsClusterWriter].[DBInstanceIdentifier,DBClusterParameterGroupStatus]' --output text --profile <profile> --region <リージョン>
   ```

   初めに名前、次に状態が出る。名前は手順 4 と 5 で使う。

   | 状態 | すること |
   | --- | --- |
   | `pending-reboot` | 再起動を待っている。手順 3 はとばし、手順 4 へ |
   | `in-sync` | 設定は読み込まれている。手順 3 へ |
   | そのほか（`applying` など） | 変えている途中である。5 分待って、この手順を打ち直す。30 分たっても変わらなければ、再起動せずに、AWS のコンソールの「RDS」でデータベースの状態とイベントを見て、AWS の管理者に相談する |

3. 次のコマンドに要る 2 つの ARN（AWS の中の住所にあたる、`arn:` で始まる文字列）を調べる。上がデータベースの ARN、下が、管理者用のパスワードが入ったシークレットの ARN である

   ```bash
   aws rds describe-db-clusters --db-cluster-identifier <prefix>-<environment>-progress-db --query 'DBClusters[0].DBClusterArn' --output text --profile <profile> --region <リージョン>
   ```

   ```bash
   aws secretsmanager describe-secret --secret-id <prefix>/<environment>/progress-db-admin --query ARN --output text --profile <profile> --region <リージョン>
   ```

   調べたら、手順 6 へ進む。
4. データベースを再起動する。数分の間、進行表の DB が使えなくなるので、だれも使っていない時間に行う

   ```bash
   aws rds reboot-db-instance --db-instance-identifier <手順 2 の名前> --profile <profile> --region <リージョン>
   ```

5. 使えるようになるまで待つ。何も出ずに終わればよい。終わったら手順 2 に戻り、`in-sync` になったことを見て、手順 3 へ進む

   ```bash
   aws rds wait db-instance-available --db-instance-identifier <手順 2 の名前> --profile <profile> --region <リージョン>
   ```

6. 設定が効いているかを見る

   ```bash
   aws rds-data execute-statement --resource-arn <データベースの ARN> --secret-arn <シークレットの ARN> --database postgres --sql "SHOW rds.restrict_password_commands" --profile <profile> --region <リージョン>
   ```

   | 結果 | すること |
   | --- | --- |
   | `on` が出る | 終わり |
   | `DatabaseResumingException` が出る | データベースが休みから起きている途中である。1 分待って打ち直す |
   | `off` が出る | 手順 7 へ |

7. 使っているパラメータグループの名前を見る

   ```bash
   aws rds describe-db-clusters --db-cluster-identifier <prefix>-<environment>-progress-db --query 'DBClusters[0].DBClusterParameterGroup' --output text --profile <profile> --region <リージョン>
   ```

8. その中の値を見る。`1` なら、手順 4 の再起動からやり直す

   ```bash
   aws rds describe-db-cluster-parameters --db-cluster-parameter-group-name <手順 7 の名前> --query "Parameters[?ParameterName=='rds.restrict_password_commands'].ParameterValue" --output text --profile <profile> --region <リージョン>
   ```

9. `1` でなければ、だれかが手で変えている。次で `1` に戻し、手順 4 からやり直す

   ```bash
   aws rds modify-db-cluster-parameter-group --db-cluster-parameter-group-name <手順 7 の名前> --parameters "ParameterName=rds.restrict_password_commands,ParameterValue=1,ApplyMethod=pending-reboot" --profile <profile> --region <リージョン>
   ```

## フロントの独自のドメイン

設定のファイルに `domain` を書くと、フロントを自分のドメイン名（例 `nd.example.com`）で開けるようになる。書かなければ、AWS が付けた名前（`….cloudfront.net`）のまま使える。実際のドメイン名は設定のファイルにだけ書き、だれでも読める所に書かない。

### 変わること

| 所 | 変わり方 |
| --- | --- |
| フロントの URL | `https://<ドメイン名>/` になる |
| 前の URL | 開くと、新しい URL の同じページへ自動で移る |
| 利用者 | 新しい URL で 1 度サインインし直す。通知を受けていた端末は、通知先に足し直す。どちらもサインインのページに案内が出る |
| 登録済みの PC | そのまま使える。登録し直さなくてよい |
| ドメインの設定 | フロント用の行（A と AAAA）と、証明書（通信を暗号化するための証明）の確認用の行（CNAME）だけが自動で足される。すでにある行は変わらない |

反映の直後の数分は、新しい URL が開けないことがある。使う人の少ない時間に行う。証明書の発行を待つため、いつもより 15 分ほど長くかかることがある。

### ホストゾーンを用意する

ホストゾーンは、「このドメイン名はどこにつながるか」を書いておく、AWS（Route 53）の台帳である。nd-factory と同じ AWS アカウントに置く。

自分に当てはまる行を選ぶ。

| 自分の状況 | すること |
| --- | --- |
| ドメインを同じ AWS アカウントの Route 53 で買った | ホストゾーンはもうある。手順 4 へ |
| ドメインを別の会社で買ったか、別の AWS アカウントで管理している | 手順 1 から行う |

1. 使う名前（例 `nd.example.com`）だけのホストゾーンを作る。元のドメイン（`example.com`）のメールやホームページに影響しない

   ```bash
   aws route53 create-hosted-zone --name <使う名前> --caller-reference "$(date +%s)" --query 'DelegationSet.NameServers' --profile <profile>
   ```

   `ns-` で始まる名前が 4 つ出る。これがこのホストゾーンの NS（ネームサーバー。台帳を持つサーバーの名前）である。
2. 「この名前のことは AWS の台帳に聞く」という案内を、元のドメインの側に足す。これを委任という。元のドメインを管理しているサービス（ドメインを買った会社の管理ページなど）で、DNS のレコードを次の内容で足す

   | 項目 | 入れる値 |
   | --- | --- |
   | 種類 | `NS` |
   | 名前（ホスト名） | 使う名前から元のドメインを除いた部分（`nd.example.com` なら `nd`） |
   | 値 | 手順 1 の 4 つの名前。1 つずつ全部 |

   元のドメイン自体のネームサーバーは変えない。変えると、メールやホームページが止まることがある。
3. 委任が効いたかを見る。手順 1 の 4 つの名前が出ればよい。効くまで数分から 2 日かかるので、出なければ時間をおいて打ち直す。出ないまま反映すると、証明書を作れずに失敗する

   ```bash
   nslookup -type=NS <使う名前>
   ```

4. ホストゾーンの ID を見る。`<ホストゾーンの名前>` は、手順 1 を行った人は使う名前、Route 53 で買った人は買ったドメインである

   ```bash
   aws route53 list-hosted-zones-by-name --dns-name <ホストゾーンの名前> --query 'HostedZones[0].[Name,Id,Config.PrivateZone]' --output text --profile <profile>
   ```

   名前が合っていて（最後に `.` が付く）、終わりが `False` ならよい。`/hostedzone/` より後ろが ID である。

### 手順

1. 上の「ホストゾーンを用意する」を済ませる
2. 設定のファイルに `domain` を足す

   ```json
   "domain": { "name": "nd.example.com", "hosted_zone_id": "<ホストゾーンの ID>" }
   ```

3. 反映する。下の「独自のドメインの反映のしかた」の、自分に当てはまる方を行う
4. GitHub の側の URL を直す。GitHub の「Settings」の「Developer settings」で行う

   | 開くもの | 項目 | 入れる値 |
   | --- | --- | --- |
   | GitHub Apps の、nd-factory 用の App | Callback URL | `https://<ドメイン名>/github/return` |
   | 同じ App | Setup URL（値が入っているときだけ） | ドメイン名の部分だけを新しいものに変える |
   | OAuth Apps の、サインイン用の App（使っているときだけ） | Homepage URL | `https://<ドメイン名>/` |

   OAuth App の「Authorization callback URL」と、Google の側の設定は変えない。
5. 新しい URL を開いてサインインする。サインインできればよい
6. セッションを開いて文を送る。返事が、読み込み直さなくても届けばよい
7. 前の URL を開く。新しい URL の同じページに移ればよい
8. 登録済みの PC が「所有PC」でつながったままなら終わり

#### 独自のドメインの反映のしかた

**反映のパイプラインを使っていない人**

1. `diff` を打つ。証明書・A と AAAA の行・フロントの配信（`AWS::CloudFront::Distribution`）・プログラムの設定が変わると出ればよい
2. `deploy` を打つ。「反映した: 」と出ればよい

**反映のパイプラインを使っている人**

順を入れ替えない。替えると、アプリの反映が権限の不足で止まる。

1. [アプリ専用の bootstrap](#アプリ専用の-bootstrap) の 1〜4 を、`domain` を書いた（やめるときは消した）設定のファイルで行う。証明書とドメインの行を扱う権限が変わる。運用する環境では、増える権限を持ち主に見せて承認をもらう
2. [運用する環境で設定を変える](settings.md#運用する環境で設定を変える) の順で、パイプラインのスタックを反映する
3. 同じ節の順で Pull Request を起点のブランチに入れ、アプリのスタックが自動で反映されるのを待つ

### 戻し方

1. 設定のファイルから `domain` を消す
2. 上の「独自のドメインの反映のしかた」の、自分に当てはまる方をもう一度行う。差分に、証明書とドメインの行が消えると出るが、進んでよい
3. AWS が付けたフロントの URL を見る

   ```bash
   aws cloudformation describe-stacks --stack-name <prefix>-<environment>-app --query "Stacks[0].Outputs[?OutputKey=='WebUrl'].OutputValue" --output text --profile <profile> --region <リージョン>
   ```

4. GitHub App の「Callback URL」を、その URL の後ろに `/github/return` を付けたものに戻す。「Setup URL」と OAuth App の「Homepage URL」を変えていたら、それも戻す
5. 利用者に、前の URL で 1 度サインインし直し、通知を受ける端末を足し直すよう伝える

利用者のデータは変わらない。ホストゾーンは消えずに残る。

## アプリのスタックを消した後に作り直す

アプリのスタックを消しても、データを守るために一部の資源は AWS に残る。残ったものと同じ名前のものは作れないため、作り直す前に、名前がぶつかるものを消す。

**消したデータは戻らない。別の環境のものを消さないよう、初めに場所を確かめる手順 A を必ず行う。** すべてのコマンドの `--profile` と `--region` は省かない。省くと、別のアカウントのデータベースを消すことがある。

| 残るもの | 名前 | 消すか |
| --- | --- | --- |
| 進行表の DB | `<prefix>-<environment>-progress-db` | 消す（手順 B） |
| 進行表の DB の管理者用のパスワードのシークレット | `<prefix>/<environment>/progress-db-admin` | 消す（手順 B） |
| とても古い版で作った利用者の表 | `<prefix>-<environment>-accounts` | あれば消す（手順 B） |
| DB のパラメータグループ・サブネットグループ・サブネット・セキュリティグループ・VPC（DB が使っていたネットワークと設定） | 自動で付いた名前など | ふつうは消さなくてよい（手順 C） |
| PC が返事を確かめるための鍵（KMS。反映のパイプラインがある設置だけ） | 名前は無い | 消さない。作り直すと新しい鍵になるので、前の鍵を使う PC は登録し直す |
| フロントのファイルの置き場・ユーザープール（サインインする人の一覧。Cognito） | 自動で付いた名前など | 消さなくてよい |

これからアプリのスタックを消す人は、**消す前に** 次を打ち、出た文字列（Stack ID）と消した日時を記録に残す。後の手順 A が確かで簡単になる。

```bash
aws cloudformation describe-stacks --stack-name <prefix>-<environment>-app --query 'Stacks[0].StackId' --output text --profile <profile> --region <リージョン>
```

### 手順 A: どのアカウントのどの地域にあったかを確かめる

パソコンの今の設定から推し量らず、次のうち手元にあるものから調べる。上にあるものほど確かなので、初めに当てはまった 1 つだけを行う。

| 手元にあるもの | 行うもの |
| --- | --- |
| 設置のコマンドでアプリのスタックを反映したときの、確認の値 | A-1 |
| 反映のパイプラインで反映していて、パイプラインのスタックを反映したときの確認の値がある | A-1 |
| スタックを消したときに控えた Stack ID | A-2 |
| どれも無い | A-3 |

**A-1: 確認の値から**

1. 確認の値を `:` で区切り、2 つ目をアカウント、3 つ目をリージョンとする。例 `3f2a9c0d1b7e:123456789012:us-west-2:app` なら、`123456789012` と `us-west-2`
2. 「最後の照合」へ進む

**A-2: Stack ID から**

1. Stack ID を `:` で区切り、4 つ目をリージョン、5 つ目をアカウントとする。例 `arn:aws:cloudformation:<region>:<account>:stack/acme-test-app/…`
2. `stack/` の後ろの名前が、自分の `<prefix>-<environment>-app` と同じことを見る。違えば別のものなので、使わない
3. 「最後の照合」へ進む

**A-3: AWS に残る、消した記録から**

消してから 90 日の間だけ使える。

1. あった可能性のあるアカウント（の profile）とリージョンの組を、すべて書き出す
2. 組の 1 つずつについて次を打ち、出た Stack ID と日時を控える。1 件見つかっても、残りの組も打つ

   ```bash
   aws cloudformation list-stacks --stack-status-filter DELETE_COMPLETE --query "StackSummaries[?StackName=='<prefix>-<environment>-app'].[StackId,DeletionTime]" --output text --profile <候補の profile> --region <候補のリージョン>
   ```

3. 消した日時の記録（作業の記録・チケットなど）と見比べる。日時の合うものが、全部の中で 1 件だけなら、それを A-2 の手順 1 と 2 で読む
4. 反映のパイプラインを使っていて、手順 3 で決まらないときは、全部の組で次も打つ。見つかったのが 1 か所だけで、日時がパイプラインを設置した記録と合うなら、その Stack ID を `:` で区切った 4 つ目と 5 つ目を使う（こちらの名前は `<prefix>-<environment>-pipeline` である）

   ```bash
   aws cloudformation describe-stacks --stack-name <prefix>-<environment>-pipeline --query 'Stacks[0].[StackId,CreationTime]' --output text --profile <候補の profile> --region <候補のリージョン>
   ```

**止める条件**

次のどれかなら、**何も消さずに止める**。

- 日時の合うものが 2 件以上ある
- 1 件も出ない
- 消した日時の記録が無く、見比べられない
- 名前だけは合っているが、ほかに確かめるものが無い

設置した人・消した人・AWS の管理者に、どのアカウントのどの地域だったかを聞く。分かるまで手順 B へ進まない。

**最後の照合**

1. これから使う profile のアカウントを見る。調べたアカウントと同じ番号が出ればよい

   ```bash
   aws sts get-caller-identity --query Account --output text --profile <profile> --region <リージョン>
   ```

2. 違う番号が出たら、そのアカウントに入れる profile に替えて、手順 1 を打ち直す。同じになるまで手順 B へ進まない

この後の `<profile>` と `<リージョン>` には、ここで決めたものを入れる。

### 手順 B: 名前がぶつかるものを消す

1. データベースの本体の名前を見る。出た名前を控える

   ```bash
   aws rds describe-db-clusters --db-cluster-identifier <prefix>-<environment>-progress-db --query 'DBClusters[0].DBClusterMembers[].DBInstanceIdentifier' --output text --profile <profile> --region <リージョン>
   ```

2. 消せないようにする守りを外す

   ```bash
   aws rds modify-db-cluster --db-cluster-identifier <prefix>-<environment>-progress-db --no-deletion-protection --apply-immediately --profile <profile> --region <リージョン>
   ```

3. データベースの本体を消す

   ```bash
   aws rds delete-db-instance --db-instance-identifier <手順 1 の名前> --profile <profile> --region <リージョン>
   ```

4. 消え終わるまで待つ。何も出ずに終わればよい。時間切れのエラーなら、同じものを打ち直す

   ```bash
   aws rds wait db-instance-deleted --db-instance-identifier <手順 1 の名前> --profile <profile> --region <リージョン>
   ```

5. データベースの全体（クラスター）を消す。どちらか **1 つだけ** を打つ。迷ったら、写しを残す方にする
   - データの写し（スナップショット）を残して消す。`<写しの名前>` は自分で決める（例 `acme-test-final-1`）

     ```bash
     aws rds delete-db-cluster --db-cluster-identifier <prefix>-<environment>-progress-db --final-db-snapshot-identifier <写しの名前> --profile <profile> --region <リージョン>
     ```

   - 写しを残さずに消す。データは戻せない

     ```bash
     aws rds delete-db-cluster --db-cluster-identifier <prefix>-<environment>-progress-db --skip-final-snapshot --profile <profile> --region <リージョン>
     ```

6. 消え終わるまで待つ。何も出ずに終わればよい。時間切れのエラーなら、同じものを打ち直す

   ```bash
   aws rds wait db-cluster-deleted --db-cluster-identifier <prefix>-<environment>-progress-db --profile <profile> --region <リージョン>
   ```

7. 管理者用のパスワードのシークレットを消す

   ```bash
   aws secretsmanager delete-secret --secret-id <prefix>/<environment>/progress-db-admin --force-delete-without-recovery --profile <profile> --region <リージョン>
   ```

8. 消えたかを見る。`ResourceNotFoundException` と出ればよい。ほかの結果なら、1 分ほど待って打ち直す

   ```bash
   aws secretsmanager describe-secret --secret-id <prefix>/<environment>/progress-db-admin --profile <profile> --region <リージョン>
   ```

9. 古い利用者の表があるかを見る。`ResourceNotFoundException` と出れば無いので、手順 C へ進む

   ```bash
   aws dynamodb describe-table --table-name <prefix>-<environment>-accounts --query 'Table.TableName' --output text --profile <profile> --region <リージョン>
   ```

10. 表の写しを残したければ取る。要らなければ、とばす

    ```bash
    aws dynamodb create-backup --table-name <prefix>-<environment>-accounts --backup-name <写しの名前> --profile <profile> --region <リージョン>
    ```

11. 表を消す

    ```bash
    aws dynamodb delete-table --table-name <prefix>-<environment>-accounts --profile <profile> --region <リージョン>
    ```

12. 消え終わるまで待つ。何も出ずに終わればよい

    ```bash
    aws dynamodb wait table-not-exists --table-name <prefix>-<environment>-accounts --profile <profile> --region <リージョン>
    ```

### 手順 C: 残ったネットワークを消すかを決める

残しても作り直しの邪魔にならず、費用もかからない。ただし、VPC の数には地域ごとの上限（はじめは 5 つ）がある。

1. 今の VPC の数を見る

   ```bash
   aws ec2 describe-vpcs --query 'length(Vpcs)' --profile <profile> --region <リージョン>
   ```

2. 次の表で決める

   | 数 | すること |
   | --- | --- |
   | 上限より少ない（ふつうは 4 以下） | 消さなくてよい。手順 D へ |
   | 上限と同じ（ふつうは 5 以上） | 残ったものを消すか、AWS に上限を上げてもらう。消すなら手順 3 へ |

3. AWS のコンソールを開き、右上のアカウントとリージョンが、手順 A で決めたものと同じことを見る
4. 「VPC」の「お使いの VPC」で、名前が `<prefix>-<environment>-vpc` のものを開く。タグの `app-prefix` と `app-env` が、自分の `<prefix>` と `<environment>` と同じことを見る。同じ名前が 2 つ以上あれば、消す前に AWS の管理者に相談する。VPC の ID（`vpc-` で始まる）を控える
5. 「RDS」の「サブネットグループ」で、VPC の欄がその ID のものを選んで消す
6. 「RDS」の「パラメータグループ」で、説明が `nd-factory progress DB` で、タグの `app-prefix` と `app-env` が自分のものを消す
7. 手順 4 の VPC に戻り、「アクション」の「VPC の削除」を押す。一緒に消えるものとしてサブネットとセキュリティグループが並ぶ。確かめて消す。一覧から VPC が消えればよい

「使用中」と出て消せないときは、無理に消さず、手順 B の 6 が済んでいるかを見る。済んでいるのに消せなければ、AWS の管理者に相談する。

### 手順 D: 作り直す

手順 B の「待つ」がすべて終わってから行う。終わる前に打つと、名前がまだ空いておらず失敗する（終了コード 8）。

- 自分で設置する人: `diff` と `deploy` を打つ
- 運用する環境: アプリのスタックを設置のコマンドで反映しない。持ち主に相談し、[反映のパイプライン](pipeline-approval.md#失敗したとき) から反映し直す

今あるスタックに、写しからデータを戻す手順は [データを戻す手順](restore-data.md) にある。手順 B で残した写しを、作り直した新しいスタックに入れる手順は、まだ無い。

## 終了コード

コマンドが終わったときに返す番号で、どこで止まったかを表す。コマンドのすぐ後に `echo $?` を打つと出る。

| 番号 | 次にすること |
| --- | --- |
| 0 | 成功。止まっていない |
| 2〜6 | AWS は変わっていない。出た文のとおりに原因を直し、同じコマンドを打ち直す。`deploy` で 3 が出て、置き場が無い・読めないとあれば、`diff` から打ち直す |
| 7 | AWS は変わっていない。`deploy` を打ち直しても直らない。`diff` から打ち直し、新しい差分を見てから、新しい確認の値で `deploy` を打つ |
| 8 | 反映の途中で失敗し、AWS は前の状態に戻った。出た文の原因を直し、`diff` から打ち直す |

それぞれの番号の意味は次のとおり。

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
