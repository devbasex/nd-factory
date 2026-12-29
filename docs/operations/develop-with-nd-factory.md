# nd-factory の開発を nd-factory のセッションで進める

nd-factory のフロントから始めたセッションが、このリポジトリの Issue を `ndf supervisor` と `ndf run` で流すときに、最初に読む引継ぎ文書である。2026-12-17 に、それまで開発を流していた会話（下の「監視役」）が書いた。

オーナーが決めた進め方は [AGENTS.md](../../AGENTS.md)・[プロジェクトの指針](../../.ndf/policy.md)・プロジェクト Skill [`nd-factory-dev-guidelines`](../../.claude/skills/nd-factory-dev-guidelines/SKILL.md) にある。この文書は、それらに無い役割の分け方と、始め方だけを書く。

## 役割

| 役 | 動く場所 | すること | しないこと |
| --- | --- | --- | --- |
| オーガナイザー（この文書を読むセッション） | nd-factory のフロントから始めたセッションのコンテナ | `ndf supervisor`・`ndf run` で Issue を実装からマージまで流す。承認と判断をオーナーに聞く。マージの後の `human:` の確かめをして、Issue を閉じる | 手段の無い操作を自分で回避して済ませること |
| 監視役 | オーナーの開発コンテナの会話 | 検証環境のフロントと、オーガナイザーの進みを見る。問題を見つけたら起票し、キューの順番の変更をオーガナイザーに頼む。オーガナイザーに手段が無い操作だけを、頼まれて代行し、結果をオーガナイザーに返す | nd-factory の Issue を流すこと。`human:` の確かめと Issue を閉じることを、頼まれずに引き取ること |

- Issue は、`human:` の確かめまで、流したオーガナイザーが受け持つ。確かめが残っても手放さない。nd-factory で開発する利用者には監視役がいないため、確かめはオーガナイザーが受け持つ形を正とする
- `human:` の項目は、確かめる前に次の 3 つに分け、どれに当たるかを Issue に書く
  - オーガナイザーが今できる: 確かめて、結果を Issue に書き、閉じる
  - 手段が足りない: 何が要るかを書く。足りない手段は種類ごとに 1 つの Issue にし、その Issue を前工程に挙げる。手段が揃うまでは、監視役に代行を頼んでよい
  - オーナーにしかできない（本人のアカウントの操作など）: 何をすれば確かめられるかを添えて、`AskUserQuestion` でオーナーに聞く。答えを受けて、オーガナイザーが結果を書いて閉じる
- オーガナイザーのコンテナに今無い手段は、AWS の資格情報・PC への SSH・手元の Chrome（検証環境のフロントへのログインを含む）・別の PC の操作である。これらが要る確かめは「手段が足りない」に分ける。フロントへのログインは、[手段の設計](../nd-factory/verification-browser.md) が決まり、オーナーの試験用アカウントの用意を待っている
- AWS の資格情報だけは、[検証環境の AWS を確かめる](#検証環境の-aws-を確かめる) の用意が済めば、反映の結果と KMS の確かめに使える。用意が済むまでは「手段が足りない」に分ける
- 監視役への代行の頼みは、Issue へのコメントに、何を・どこで・どうなれば済みかを書いて頼む。待つ間は、ほかの Issue を先に進める
- 監視役からの頼みは、会話へのメッセージか、コンテナの中で打つ `ndf supervisor --ask` で届く。どちらも順番の変更・起票の知らせ・代行の結果だけで、設計・リリースの承認は含まない。承認はオーナーだけがする

### 出動の記録

監視役が、nd-factory のシステムの問題を代わりに調べるか直したら（出動）、そのたびに [#988](https://github.com/devbasex/nd-factory/issues/988) へ「出動の記録」の見出しでコメントを書く。頼まれた代行も含める。書くのは次の 3 つである。

- 起きたこと
- nd-factory の中だけで解けなかった理由（足りなかった手段）
- 直す Issue。手段が [足りない手段](../nd-factory/self-diagnosis.md#足りない手段) のどれかに当たれば、その番号

## 始め方

1. この文書・`AGENTS.md`・`.ndf/policy.md`・`nd-factory-dev-guidelines` を読む
2. `git pull --ff-only` で `main` を最新にし、根で `npm ci` を打つ
3. 次のコマンドで流し始める

   ```bash
   ndf supervisor --detach --concurrency 3
   ```

4. `ndf supervisor --status` で、流している Issue と順番を見て、下の「最初に流すもの」と違えば `ndf supervisor --ask "<頼み>"` で直す
5. 結果の `next`（`ndf supervisor --wait`）を背景で張る。戻るたびに中身を読み、オーナーへ短く報告して、次の `next` を張る。中継が自動で待ちを張る環境（`NDF_RELAY_REWAKE=1`）では、自分で張らない

同時に流す数は 3 から始める。同じ PC で別のプロジェクトも流しており、数を増やすとテストの CPU を取り合うためである。増やすときは、CPU の負荷を見てからにする。

## 最初に流すもの

状態の正は GitHub の Issue と Pull Request である。下は 2026-12-17 の時点の順番で、済んでいれば飛ばす。

1. [#956](https://github.com/devbasex/nd-factory/issues/956)（表示のみのコンテナを「その他のコンテナ」に出す）。前工程の #952 はマージ済みで、すぐ流せる
2. 監視役とオーナーが新しく起票したもの。順番は、Skill の「開発の優先順位」で決める
3. [PR #747](https://github.com/devbasex/nd-factory/pull/747)（core の重複の解消）。`main` と衝突しているので、上の 2 つが無く、スロットが空いたときに解消する
4. ミッションモードの Issue。最初の作りは済み、今は残りの Issue をほかと同じように流してよい。チャットモードの Issue を優先し、空いた枠で流す（[実装計画](../nd-factory/plan.md#ミッションモード)）

次のものは流さない。

| Issue | 理由 |
| --- | --- |
| #680〜#682（VS Code の組み込み） | 保留中 |
| #273（答えの帯がフォーカスを隠す恐れ） | オーナーが流さないと決めた |
| #29（使える量と費用） | 急がない |
| ラベル `ndf: waiting` が付き、`human:` の確かめだけが残るもの | 実装は済んでいる。`ndf run` では流さず、オーガナイザーが上の「役割」の 3 つの分け方で確かめて閉じる |

今は流さない Issue は、次のどちらかで表す。流さないための印の Issue を作って前工程に付けることはしない。

- まとめて外す: 流す範囲の設定で、流すものだけに絞る。`ndf supervisor --scope "milestone:<題>"` か `ndf supervisor --scope "label:<名前>"` を打つと、範囲の外の Issue は計画に入らない。`--scope all` で絞りを外す
- 1 件だけ待たせる: その Issue の本文の `## 着手の条件` に、何が揃えば流すかを書く。別の Issue を待つなら `- [ ] after: #<番号>`、方針が決まるのを待つなら `- [ ] decide: <決めること>` と書く。揃うまで NDF は流さない。`decide:` の行は、指針と MVV で決まるものはレフェリーが決め、決まらないものだけをオーナーに聞く

ラベル `ndf: running (<マシンの名前>)` が付いた Issue は、別のマシンが流しているか、途中で止めたものである。NDF が二重に流すのを止めるので、ラベルを手で外さない。

## 守ること

オーナーの決定のうち、進める中で毎回効くものである。

使うコマンドと使う時機は、ここに書かず、セッションの始めに hook が会話へ入れるオーガナイザーの目録に従う。目録は NDF が持ち（devbasex/ai-plugins#6510）、nd-factory のセッションにだけある手段（`nd-approvals`・`nd-doc`・`session.sh update-ndf`）は `.ndf/settings.json` の `organizer.commands` で足す（#1373）。承認ゲート・人の作業（`human:` の行）・NDF の新しいバージョンが出ると、hook がその手段を 1 行で添える。

- 承認と判断は `AskUserQuestion` で聞く。会話の途中の文は、オーナーのフロントに届かないことがある。承認ゲートの外の判断は、推奨の案で決めて報告に書く
- 承認は、作る前（設計書かモックを先に作る Issue は設計の承認、先に作らない Issue は standard の類だけが要求の承認）と、リリースの前（GitHub Release とタグを作る前の設計・リリース承認 1 回）に受ける。`main` へのマージは承認を待たない（反映先は検証環境だけ）。Issue にラベル `ndf: approve-before-merge` を付けない（2026-12-17 のオーナーの決定。作る前の承認は #1960・#2697）
- 報告は日本語で、Issue と Pull Request の番号には題か URL を添える。使った量はトークンで書き、ドルでは書かない
- 実機の確かめが要る受け入れ条件は、`human:` を先頭に付けて Issue に残す。確かめていないものを済んだと書かない
- NDF の不具合と足りない機能は、回避して終わらせず、`devbasex/ai-plugins` に起票する
- 人に見せる報告・比較・図は `nd-doc publish` で共有文書に出し、URL を会話に書く
- 承認待ち・問い合わせの行がフロントにどう出るか（何行か・同じ判断が二重に出ていないか）は、セッションのコンテナの中で `nd-approvals` を打って見る。nd ランタイムがフロントへ送る行が 1 行ずつ出て、同じ Issue の重なりには `[重なり]` が付く。この確かめをオーナーのフロントに頼まない（確かめの環境 `session-approvals`）
- 環境変数の一覧（`env` など）を出力しない。秘密の値が会話の記録に残るためである
- このリポジトリは公開である。検証環境のドメイン・PC の名前・AWS の資源の名前を、Issue・Pull Request・コミットに書かない
- 実行中のセッションのコンテナを作り直さない。会話が切れる

## マージの後

`main` へのマージで、検証環境への反映が自動で始まる。オーガナイザーは反映を待たずに次の Issue を流してよいが、マージした Issue の `human:` の確かめは、反映の後にオーガナイザーが戻って受け持つ。反映の確かめ・PC の nd ランタイムの更新の確かめ・`human:` の確かめは、上の「役割」の 3 つの分け方で進める。オーガナイザーに手段が無い操作だけを監視役に頼み、結果を受けてオーガナイザーが Issue を閉じる。

反映が失敗したと分かったときは、オーガナイザーが Issue を起票し、最優先で流す。監視役が先に見つけたときは、監視役が起票し、オーガナイザーに最優先で流すように頼む。

## 検証環境に届いたかを NDF に見せる

NDF は、AI が開発を順番に進めるのを受け持つ、nd-factory の中の道具である。作った変更が検証環境（本番の前に試すための nd-factory）に届いたかも、NDF が調べる。ここでは、調べる先の URL を NDF に教える。

教えるまで、NDF はどの変更も「まだ届いていない」と見なす。そのため、変更を取り込んだ（マージした）後の AI の確かめと、人が行う受け入れテストが始まらない。

登録できるのは、チームのオーナーだけである。登録は 1 回だけでよい。

### 済んでいるかを見分ける

URL は「シークレット」として登録する。シークレットは、パスワードや URL のように人に見せたくない値を、nd-factory に預けてセッションに渡すものである。

1. nd-factory を開き、人の形のマークを押す。メニューが出る
2. 「プロジェクト」を押す。プロジェクトの一覧が出る
3. nd-factory の開発に使っているプロジェクトの名前を押す。そのプロジェクトの設定が出る
4. 「シークレット」を押す。その下に、登録済みのシークレットの一覧が出る
5. 一覧に `VERIFY_VERSION_URL` があるかを見て、次の表で始める所を決める

| 一覧の様子 | 始める所 |
| --- | --- |
| `VERIFY_VERSION_URL` が無い | 「[URL を調べる](#url-を調べる)」から、順に全部行う |
| `VERIFY_VERSION_URL` があり、「値が未登録」と出ている | 「[URL を調べる](#url-を調べる)」を行う。次に、一覧の `VERIFY_VERSION_URL` を押して開き、「値を入力」から、出来上がりの URL を登録する。「[URL を登録する](#url-を登録する)」は飛ばし、「[セッションに渡す](#セッションに渡す)」へ進む |
| `VERIFY_VERSION_URL` があり、「値が未登録」と出ていない | 登録は済んでいる。「URL を調べる」と「URL を登録する」を飛ばし、「[セッションに渡す](#セッションに渡す)」から行う |

「マージ後の確認」や「受け入れテスト」がもう進んでいるなら、全部済んでいる。何もしなくてよい。どこまで済んだか分からないときは、「セッションに渡す」から行えばよい。もう渡してあれば、その途中で分かる。

### URL を調べる

1. ブラウザーで、検証環境の nd-factory を開く。いつもの表示が出る
2. アドレス欄の URL を、`https://（検証環境の名前）/config.json` に書き換えて、Enter を押す。`https://test.example.com/projects` なら、`https://test.example.com/config.json` にする。設定の値が文字で並ぶ
3. その中から `api_url` を探し、すぐ右にある `https://` で始まる値をメモに写す。前後の `"` は写さない
4. 写した値の最後の文字を見る。`/` なら、その `/` を消す。`/` でなければ、そのままにする
5. 値の後ろに `/version` を付ける。これが出来上がりの URL である。`/version` の前の `/` が 1 つだけなら、正しい

| 写した値の例 | 出来上がりの URL |
| --- | --- |
| `https://api.example.com` | `https://api.example.com/version` |
| `https://api.example.com/` | `https://api.example.com/version`（`//version` にしない） |

出来上がりの URL は、GitHub など、ほかの人が見る所に書かない。

### URL を登録する

1. 「[済んでいるかを見分ける](#済んでいるかを見分ける)」の 1〜4 で、シークレットの一覧を開く
2. 一覧の下の「シークレットを登録」を押す。ツールの一覧が出る。ボタンが無ければ、チームのオーナーに頼む
3. ツールの一覧の最後にある「その他（一覧にないもの）」を押す。自分で入力する欄が出る
4. 「名前」に `VERIFY_VERSION_URL` と入力する
5. 「何のキーか（必須）」に「検証環境のバージョンを読む URL」と入力する
6. 「値」に、出来上がりの URL を入力する
7. 入力欄の下の「渡し方・渡すときを変更」の横に、「環境変数」と出ているのを見る。初めからこうなっているので、変えない
8. 「登録」を押す。「シークレットを登録しました」と出て、一覧に `VERIFY_VERSION_URL` が並ぶ

### セッションに渡す

登録した URL は、計画を回しているセッションに渡す。計画を回しているセッションとは、AI が nd-factory の開発の仕事を、順番待ちの並びから次々に進めているセッションのことである。

1. 左の一覧で、名前の下に「（PC の名前） › nd-factory」と出ているセッションを押す。会話が出る
2. 会話の上の「進捗」の行を見る。「実行中 2」「順番待ち 5」のように件数が出ていれば、計画を回しているセッションである。「実行はありません」なら違うので、一覧に戻ってほかのセッションを押す。迷ったら、会話で「このセッションで nd-factory の計画を回していますか」と聞く
3. 会話の上の、セッションの名前と同じ段にある「⋯」を押す。メニューが出る
4. 「シークレットを渡す」を押す。「シークレットを渡しますか」という小さな窓が出る。`VERIFY_VERSION_URL` が並んでいなければ、もう渡してあるので、窓を閉じて「[計画を動かし直す](#計画を動かし直す)」へ進む
5. `VERIFY_VERSION_URL` にチェックを付ける。初めから付いていれば、そのままにする
6. 同じ窓に「1 回再開すると届きます」と出ているかを見て、覚えておく。横に「再起動」が出ていても、ここでは押さない。先に押すと、渡さないまま窓が閉じる
7. 「渡す」を押す。「このセッションに渡すシークレットに追加しました」と出る

6 で「1 回再開すると届きます」と出ていたときだけ、続けて次を行う。出ていなければ、「計画を動かし直す」へ進む。

1. 会話の上の「⋯」を押す。メニューが出る
2. 「再起動」を押す。「再起動を指示しました」で始まる文が出て、セッションが止まり、続けて自動で再開する。会話は消えない
3. 数分待つ。会話の上の表示が「指示待ち」か「実行中」になれば、再開できている。「停止中」のままなら、会話の上の「再開」を押し、同じ表示になるまで待つ

### 計画を動かし直す

渡した URL は、計画を動かし直すまで使われない。動かし直しは、そのセッションの Claude（会話の相手の AI）に頼む。

1. 同じセッションの会話の入力欄に、次の文を入力して送る。Claude が作業を始める

   ```text
   計画（ndf supervisor）をいったん止めて、もう一度動かしてください。
   その後、VERIFY_VERSION_URL で検証環境のバージョンを読めるかを確かめてください。
   「動かし直せたか」と「バージョンを読めたか」を教えてください。URL は書かないでください。
   ```

2. Claude の返事を待つ。進めている仕事を区切りのよい所で止めるので、時間がかかることがある。「計画を動かし直しました。検証環境のバージョンを読めました」のように、2 つともできたという返事が来れば、動かし直せている
3. 会話の上の「進捗」の行を見る。「中断」が出ておらず、「実行中」か「順番待ち」の件数が出ていれば、計画は動いている

「読めない」と返ってきたら、登録した URL が正しいかを確かめる。「[URL を調べる](#url-を調べる)」で URL を作り直し、シークレットの一覧の `VERIFY_VERSION_URL` を開いて「値を入れ替える」で直す。その後、もう一度この章の 1 から行う。

ここまで済むと、NDF が検証環境のバージョンを読み、変更が届いたかを自分で見分けるようになる。その後は、次のように進む。

- **マージの後の確かめ**: 変更が検証環境に届くと、AI が自動で始める。「進捗」の「マージ後の確認」で様子が見える
- **受け入れテスト**: 変更が届き、AI の確かめも済むと、「進捗」の「受け入れテスト」に並ぶ。人が「テスト開始」を押すと始まる

Claude が確かめるときは、そのセッションで `curl -sI -X GET "$VERIFY_VERSION_URL"` を打ち、応答に `nd-service-version` があれば読めている。人が打つ必要は無い。

## 検証環境の AWS を確かめる

[確認のロール](../nd-factory/detail/pipeline.md#確認のロール) で、反映の結果・KMS の効き・サーバーの失敗と量を確かめる。できることと危険は、そちらに書いてある。

### 用意（オーナーが 1 回だけ行う）

[1 時間の証明](../nd-factory/detail/secrets.md#1-時間の証明oidc) の 4 段（[#1020](https://github.com/devbasex/nd-factory/issues/1020) まで）が検証環境と PC に届いてから行う。

1. 設定のファイルに `cloud_federation` が無ければ先に足し、[設定を変える手順](settings.md#運用する環境で設定を変える) でアプリのスタックまで反映する。発行者の URL（API の端点の下の `/oidc/cloud`）に `/.well-known/openid-configuration` を足した所が 200 を返せば、公開されている
2. 設定のファイルの手元のコピーへ `pipeline.check_role` を足し、[設定を変える手順](settings.md#運用する環境で設定を変える) でパイプラインのスタックを反映する。このキーを知らない版の準備は設定を読めずに止まるので、このキーを足した変更が `main` に入った後に行う
3. フロントのプロジェクトの設定の AWS の連携に、ロール `<prefix>-<environment>-check` の ARN を入れ、渡し方を `ask` にする
4. プロジェクトのシークレットに、環境変数 `CHECK_INSTALLATION`（`<prefix>-<environment>`）と `AWS_REGION` を登録する。名前をリポジトリに書かずに渡すためである。`ND_` で始まる名前は[登録できない](../nd-factory/detail/secrets.md#登録する操作)
5. サーバーの失敗と量を読むには、設定のファイルに `environment_kind` を `development` で足し、2 と同じ手順でパイプラインのスタックを反映する

### 反映の結果を見る

連携を選んで始めたセッションで打つ。出力には資源の名前が出るので、Issue には結果だけを書く。

```bash
# 新しい順に 5 件の実行と、その状態
aws codepipeline list-pipeline-executions --pipeline-name "$CHECK_INSTALLATION-pipeline" --max-items 5 \
  --query 'pipelineExecutionSummaries[].[pipelineExecutionId,status,sourceRevisions[0].revisionId]'

# 1 つの実行の段ごとの結果。externalExecutionId は <プロジェクトの名前>:<記録の名前>、externalExecutionSummary は失敗の要約
aws codepipeline list-action-executions --pipeline-name "$CHECK_INSTALLATION-pipeline" \
  --filter pipelineExecutionId=<実行の ID> \
  --query 'actionExecutionDetails[].[stageName,status,output.executionResult.externalExecutionId,output.executionResult.externalExecutionSummary]'

# 失敗した段の記録（反映なら deploy、準備なら prepare）
aws logs filter-log-events --log-group-name "$CHECK_INSTALLATION-deploy" \
  --log-stream-names <記録の名前> --query 'events[].message' --output text
```

確認のロールで記録を読めるのは、準備と反映の段だけである。`SessionImage` と `SessionImagePrune` の段が失敗した理由は、段ごとの結果に出る失敗の要約で見る。`SessionImagePrune` の失敗は、1 回だけ自動でやり直される。

失敗と、成功に戻ったことだけを受け取るには、根で `npm run --silent deploy-notice` を打つ。出るのはコミットと段の名前だけである。何を 1 回だけ出すかは [反映の失敗の知らせ](../nd-factory/detail/pipeline.md#反映の失敗の知らせ) にある。

マージしたコミットの実行が `Succeeded` なら、反映は済んでいる。後のマージに追い越された実行は `Superseded` になるので、そのコミットを含む後の実行を見る。

### 別の行の暗号文を復号できないと確かめる

```bash
key="$(aws cloudformation list-stack-resources --stack-name "$CHECK_INSTALLATION-app" --output text \
  --query "StackResourceSummaries[?ResourceType=='AWS::KMS::Key' && starts_with(LogicalResourceId, 'SecretsKey')].PhysicalResourceId" | tr -d '[:space:]')"
work="$(mktemp -d)"
printf 'check' > "$work/plain"
aws kms encrypt --key-id "$key" --plaintext "fileb://$work/plain" \
  --encryption-context purpose=secret,holder_id=check,secret_id=row-a \
  --query CiphertextBlob --output text | base64 -d > "$work/cipher"

# 同じ行: 復号できる（check と出る）
aws kms decrypt --key-id "$key" --ciphertext-blob "fileb://$work/cipher" \
  --encryption-context purpose=secret,holder_id=check,secret_id=row-a --query Plaintext --output text | base64 -d

# 別の行: 復号できない
aws kms decrypt --key-id "$key" --ciphertext-blob "fileb://$work/cipher" \
  --encryption-context purpose=secret,holder_id=check,secret_id=row-b
```

1 つ目が `check` を返し、2 つ目が `InvalidCiphertextException` で失敗すれば、確かめは済みである。`AccessDeniedException` は権限の設定の誤りで、KMS が断った証拠にならない。

### サーバーの失敗と量を読む

[診断の関数](../nd-factory/server-diagnosis.md) を呼ぶ。ログの本文は読めず、返るのは件数と量の集計だけである。1 日（UTC）に 30 回までで、すべてのセッションの分を合わせて数える。

```bash
# <prefix>_<environment>_check-read
check_read="${CHECK_INSTALLATION%-*}_${CHECK_INSTALLATION##*-}_check-read"
work="$(mktemp -d)"
aws lambda invoke --function-name "$check_read" --cli-binary-format raw-in-base64-out \
  --payload '{"kind":"failures","from":"2026-12-27T01:00:00Z","to":"2026-12-27T03:00:00Z"}' "$work/out.json"
cat "$work/out.json"
```

| `kind` | 読めるもの |
| --- | --- |
| `failures` | 失敗した操作の名前・エラーの種類・件数・時刻 |
| `changes` | 状態を変える操作の結果と、セッションの状態の変わる前と後 |
| `reads` | 操作ごとの読み取り単位の合計・1 回あたり・要求の数と、全操作の合計。`local_sessions.list` には、読み方ごとの内訳（`readings`）も付く |
| `writes` | 操作ごとの書き込み単位の合計・1 回あたり・要求の数・テーブルごとの内訳と、全操作の合計 |
| `storage` | ロググループの保持の期限・残る量・1 日に書く量と、フロントの置き場の個数と容量。`from` と `to` を付けない |

- 期間は UTC で、1 回に 24 時間まで、30 日前までである。`truncated` が真なら、期間を狭めて読み直す
- `{"refused": …}` が返ったら断られている。理由は[断るとき](../nd-factory/server-diagnosis.md#断るとき)にある。`query_failed` のエラーの種類と、1 回に読んだ量（`bytes_scanned`）は、`--log-type Tail --query LogResult --output text` を足し、`base64 -d` に通して読む
- `other` は、決めた形に当たらず名前を伏せた値である

## 会話を引き継ぐとき

会話が長くなると、中継が引継ぎ文書を書かせて新しい会話に替える。その文書は、Git の管理外の `.ndf/handoff/` に `organizer-nd-factory.md` の名前で作る。この文書には、進みや状態を書き足さない。役割か始め方が変わったときだけ、Pull Request で直す。
