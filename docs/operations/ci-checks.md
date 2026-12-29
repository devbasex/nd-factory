# CI の検査の秘密と持ち主の操作

参照の検査と漏れの検査は、照合の語と実際の値の正規表現をリポジトリの外の秘密から受ける。この文書は、持ち主が GitHub の設定で行う操作と、検査ごとにどの実行が秘密を受け、誰に結果が見えるかをまとめる。仕組みは [漏れの検査](../nd-factory/detail/leak-check.md) にある。

## 検査ごとの秘密の受け方と結果の見え方

| 検査 | 動く実行 | 受ける秘密 | 結果が見える人 |
| --- | --- | --- | --- |
| `ref-check`（`ci.yml`） | Pull Request と、main の 1 日 3 回の定期と手動の実行（main への push では動かない） | `REF_CHECK_TERMS`（Actions の秘密。Dependabot の Pull Request では Dependabot の秘密） | 誰でも（公開の記録） |
| `leak-check`（`ci.yml`） | Pull Request だけ | 受けない。既定の規則と `.gitleaks.toml` だけで、今の木と分岐点から head までを探す | 誰でも（公開の記録。必須のチェック） |
| `leak-check-push`（`leak-check-push.yml` と `ci.yml`） | main への push ごと（`leak-check-push.yml`）と、main の 1 日 3 回の定期と手動の実行（`ci.yml`。リリースのために NDF が起動する実行を含む）。push ごとの実行は、続けてマージすると始まる前に取り消されることがある。`ci.yml` の実行は、後の push では取り消されない | 環境 `leak-scan` の秘密 `LEAK_CHECK_PATTERN`・`LEAK_CHECK_RECORD_KEY` と変数 `LEAK_CHECK_REQUIRE_PATTERN` | 誰でも（公開の記録）。実際の値の規則 `nd-real-value` の当たりは件数の行（`leak-scan-secret: nd-real-value: <件数> 件`）だけで、場所を出さない。必須のチェックではない |
| `synth`（`ci.yml`） | Pull Request と、main の 1 日 3 回の定期と手動の実行 | `DOCKERHUB_USERNAME` と `DOCKERHUB_TOKEN`（Actions の秘密。`npm run build:web` を打つ 2 つの手順だけが受ける）。渡らない実行では認証なしで読む | 誰でも（公開の記録）。名前と token は出さない |

- Pull Request を誰が作ったか（fork・同じリポジトリのブランチ・Dependabot）で、検査の中身は変わらない（`synth` が Docker Hub を読むときの認証の有無だけは、秘密が渡るかで変わる）。起動した人で分ける条件は置かない（CI の定義のテストが落とす）
- 実際の値の探しは、`main` へのマージの条件にしない。マージの後の `leak-check-push` が成功していないコミットは、リリースしない（[リリースの承認と作り方](pipeline-approval.md#リリースの承認と作り方)）

### 残る経路と持ち主が見張る点

秘密を隔てても、次の経路は残る。

| 経路 | 届くもの | 持ち主がすること |
| --- | --- | --- |
| main のルールセットを外せる人（直の push はルールセットが拒むが、リポジトリの管理の権限を持つ人はルールセットを外せる） | main の上のワークフローかスクリプトを書き換えて、環境 `leak-scan` の秘密を読める | ルールセットの変更の履歴と、main への直の push を見張る |
| main へマージできる人 | 同上 | 書き込みの権限を持つ人を最小にし、「[秘密を受けて動くコードと設定の一覧](../nd-factory/detail/leak-check.md#秘密を受けて動くコードと設定の一覧)」のファイルを変える Pull Request では、秘密を外へ送る処理が無いかをレビューで見る |

## 秘密と変数の登録

| 置き場所 | 名前 | 種類 | 値 |
| --- | --- | --- | --- |
| 公開のリポジトリの環境 `leak-scan` | （環境の設定） | 環境 | 使えるブランチ（deployment branch policy）を `main` だけにする |
| 公開のリポジトリの環境 `leak-scan` | `LEAK_CHECK_PATTERN` | 環境の秘密 | 実際の値の正規表現（`'''` と改行を含めない） |
| 公開のリポジトリの環境 `leak-scan` | `LEAK_CHECK_RECORD_KEY` | 環境の秘密 | `openssl rand -hex 32` で作った乱数（32 文字以上）。[実際の値の規則で探し終えたコミットを記録する](../nd-factory/detail/leak-check.md#探し終えたコミットの記録) のに使う。登録が無くても検査は動くが、この規則だけは毎回すべてのコミットを探す。変えると、次の回がすべて探し直す |
| 公開のリポジトリの環境 `leak-scan` か公開のリポジトリ | `LEAK_CHECK_REQUIRE_PATTERN` | 変数 | `1`。秘密が空の `leak-check-push` を落とす |
| 公開のリポジトリ | `REF_CHECK_TERMS` | Actions の秘密と Dependabot の秘密の 2 か所 | 照合の語（今のまま） |
| 公開のリポジトリ | `REF_CHECK_REQUIRE_TERMS` | Actions の変数 | 今のまま |
| 公開のリポジトリ | `DOCKERHUB_USERNAME`・`DOCKERHUB_TOKEN` | Actions の秘密 | Docker Hub の利用者の名前と、Personal access token（下の「[Docker Hub の認証情報](#docker-hub-の認証情報)」） |

- 公開のリポジトリの Actions の秘密には `LEAK_CHECK_PATTERN` を置かない。登録していれば消す（`pull_request` の実行の Pull Request のコードから読めるため）
- **Dependabot の Pull Request で要る操作は無い。** Pull Request の側の `leak-check` は秘密を受けないので、Dependabot の Pull Request でも秘密の欠けで落ちない。**Dependabot の秘密には `LEAK_CHECK_PATTERN` を登録しない**（Dependabot が起動した実行で、Pull Request のコードと更新した依存から読めるため）
- 環境 `leak-scan` を使えるのは、main で動く `leak-check-push`（push ごとと、`ci` の定期・手動の実行）だけである。main のほかのブランチで `ci` を手動で起動すると、`leak-check-push` は環境を使えずに落ちる。Pull Request の側の実行はマージの参照（`refs/pull/<番号>/merge`）で動くので、ワークフローを書き換えて環境を指しても秘密を受けられない

## Docker Hub の認証情報

`synth` は、nd ランタイムを束ねるときに、公式の Node.js のイメージの要約値を Docker Hub から読む。認証なしの読み取りは IP ごとに数えられ、GitHub Actions の実行機の IP はほかの利用者も使うので、変更と関わりなく 429 で断られることがある。秘密を登録すると、登録した利用者の回数で数えられる。登録しなくても、CI は認証なしで読んで動く。

### 作り方

1. [Docker Hub](https://app.docker.com/) にサインインし、Account settings → Personal access tokens → Generate new token を開く
2. 権限（Access permissions）を「Public Repo Read-only」だけにし、期限（Expiration date）を決めて作る。パスワードは使わない。token は作ったときに 1 度だけ出る
3. このリポジトリの Settings → Secrets and variables → Actions → New repository secret で、`DOCKERHUB_USERNAME` に Docker Hub の利用者の名前を、`DOCKERHUB_TOKEN` に token を登録する。片方だけでは使われず、認証なしで読む

Dependabot の秘密には登録しない。フォークと Dependabot の Pull Request には渡らず、認証なしで読む。

同じリポジトリの枝からの Pull Request では、そのコードと依存がこの token を読める。漏れても公開のイメージを読む回数を使われるだけで済むよう、権限を広げない。

### 替え方

期限が切れるか取り消された token では、`synth` が 401 と秘密の名前を出して止まる（読み直さない）。次の順で替える。

1. 上の手順で新しい token を作り、`DOCKERHUB_TOKEN` を更新する（Settings → Secrets and variables → Actions の鉛筆の印）
2. Actions の `ci` を手で起動し（Run workflow）、`synth` が通ることを見る
3. Docker Hub の Personal access tokens で、古い token を消す

漏れたときは、先に古い token を消す。急いで CI を通すときは、秘密を 2 つとも消せば認証なしで読む。

## 文書を公開する GitHub Pages の設定

`docs-pages.yml` は、`main` へのマージのたびに `docs/nd-factory/` の HTML を GitHub Pages へ出す。Pages が無効の間は `docs-deploy` が失敗する。持ち主が初めに 1 度だけ、次を行う。

1. リポジトリの Settings → Pages → Build and deployment の Source を「GitHub Actions」にする
2. Actions の `docs-pages` を `main` で手で起動し（Run workflow）、`docs-deploy` に出る URL で目次と図を見る

公開をやめるときは、Settings → Pages で公開を取り下げ（Unpublish site）、`docs-pages` のワークフローを無効にする。

## 道具とイメージの版を最新に保つ Renovate の設定

CI と開発の道具とイメージの版は、Renovate が新しい版の Pull Request を `main` へ出し、必須の検査がすべて通ればマージする（仕組みは [CI の道具とイメージの版](../nd-factory/detail/ci.md#道具とイメージの版)）。設定は `.github/renovate.json` にある。持ち主が初めに 1 度だけ、次を行う。

1. GitHub App の Renovate（Mend が出す、公開のリポジトリは無料のもの）を、このリポジトリだけに入れる。設定のファイルが既定のブランチにあるので、始めの設定の Pull Request（onboarding）は出ない
2. `main` のルールセットで、Pull Request の必須の検査（`.ndf/project.json` の `ci.required_checks`）を求める。ルールセットがレビューの承認も求めるなら、Renovate の App をバイパスの一覧に足すか、Renovate の Pull Request を人が承認する運用にするかを決める。承認を求めたままバイパスしないと、Renovate はマージできず、Pull Request が開いたまま溜まる
3. Renovate が開く課題「Dependency Dashboard」で、出した Pull Request と、検査が落ちてマージされずに残った Pull Request を見られることを確かめる

検査が落ちた Pull Request は、その枝にコミットを足して直す（スクリーンショットの撮り直し・NDF の契約の食い違いの直しなど）。直せば、Renovate が次の実行でマージする。

止めるときは、Renovate の App をこのリポジトリから外すか、`.github/renovate.json` に `"enabled": false` を足す。

## 手元の検査に要る道具

この文書の手元の検査（手で探す手順と、次の「commit の時点の手元の検査」）は、始める前に端末の道具の版を確かめる。

| 道具 | 最低の版 | 版の確かめ方 |
| --- | --- | --- |
| Python（`python3` が 3.11 以上ならそれを使う。古いか無ければ、`PATH` にある `python3.<番号>` から 3.11 以上で番号が最も大きいものを選ぶ） | 3.11 | `python3 --version`。古ければ `python3.14 --version` のように、入れた番号の名前でも確かめる |
| Git | 2.40 | `git --version` |
| gitleaks（隣に既定の設定のファイル `gitleaks.default.toml` を置く） | 固定の版（`tools/checks/install-gitleaks.sh` の `GITLEAKS_VERSION`） | `gitleaks version` |

版が足りないと、`leak-scan.sh` は起動時に `leak-scan: tomllib を読み込める python3（3.11 以上）が無い` と入れ方の行か、`leak-scan: git が 2.40 より古い` を出して終了コード `1` で終える（Git の版は履歴の探しでだけ確かめる）。この終了は当たりの有無を判定していないので、道具を新しくしてから打ち直す。gitleaks は、手で探す手順では `install-gitleaks.sh` を打って固定の版を置く。commit の時点の検査では、Linux の x86_64 と aarch64 なら自動で置かれる。

## commit の時点の手元の検査

`npm ci` を打つと、`git commit` のたびに漏れの検査が、ステージした内容だけを Pull Request の `leak-check` と同じ 2 つの規則（`tools/checks/gitleaks-default.toml` と `.gitleaks.toml`）で探し、当たりがあれば commit を止める。途中のコミットに作り物の値が残り、強制 push で書き直す事態を手元で防ぐ。秘密 `LEAK_CHECK_PATTERN` は受けないので、実際の値の規則では探さない。実際の値は、main への push の後に `leak-check-push` が見つける。仕組みは [漏れの検査](../nd-factory/detail/leak-check.md) の「手元の検査」にある。

### 設定されるときと、設定されないとき

`npm ci`（と引数なしの `npm install`）の `prepare` が、`core.hooksPath` を `.githooks` にする。clone 先と、その後に作った worktree の両方で効く。`hooks-path:` で始まる行が `npm ci` の出力に出たときは、設定されなかった理由か次にする手順である。

| `npm ci` の出力 | 意味と次にすること |
| --- | --- |
| 出ない | すでに `core.hooksPath` が `.githooks` で、何も変えていない |
| `hooks-path: core.hooksPath を .githooks にした。…` | 設定した。次の commit から検査が動く |
| `hooks-path: git が無いので…` か `git の作業ツリーでないので…` | 設定していない。clone 先で `npm ci` を打ち直せば設定される |
| `hooks-path: 既存のフック（…）があるので設定しなかった。…` | 設定していない。下の「前からのフックを持っている人」に従う |
| `hooks-path: core.hooksPath がすでに <値> なので上書きしなかった。…` | 設定していない。下の「前からのフックを持っている人」に従う |
| `hooks-path: core.hooksPath を書けなかったので…` | `git config --local core.hooksPath .githooks` を打つ |

`npm ci --ignore-scripts` では設定されない。そのときは手元の検査が動かないだけで、Pull Request の `leak-check` は同じ当たりを止める。

### 前からのフックを持っている人

前から使っているフックは、`.githooks` へ移さず、元の場所に置いたままにする。起点（`.githooks/pre-commit`）が、前からの `pre-commit` を先に起動し、続けて手元の検査を起動して、どちらかが失敗すれば commit を止める。

| 今の状態 | 打つもの |
| --- | --- |
| `core.hooksPath` が未設定で、`.git/hooks` に前からのフックがある | `git config --local core.hooksPath .githooks` だけ。前からの `pre-commit` は `.git/hooks` のまま起動される |
| `core.hooksPath` が別のディレクトリ（`<値>`）を指している | `git config --local leakcheck.chainedHooksPath <値>`、続けて `git config --local core.hooksPath .githooks`。`<値>` は `~/` で始めてもよく、相対パスは作業ツリーの根から読まれる |

起動されるのは、前からの `pre-commit` だけである。前からの `commit-msg`・`pre-push` などのフックは、`core.hooksPath` を `.githooks` にすると動かなくなる。それらが要るときは、設定せずに Pull Request の検査に任せる（手元の検査は止まらないが、Pull Request の `leak-check` は同じ当たりを止める）。

### commit が止まったとき

出力は標準エラーに出る。最後の `staged-leak-scan:` の行が、止めた理由と次にすることである。

| 出力 | 意味と次にすること |
| --- | --- |
| `leak-scan: 当たり <規則> <ファイル>:<行>` の行と、続く `staged-leak-scan: <規則のパス> の探しが終了コード 1 で終わった…` | ステージした内容に当たりがある。当たった値は出ない。出たファイルの出た行を直してステージし直す。正当な当たりは「正当な当たりを規則単位で外す」に従う |
| `staged-leak-scan: …の探しが終了コード 2 で終わった…` | `.gitleaksignore` をステージしたか、規則のファイルが無い。`.gitleaksignore` は使えないので、ステージから外す |
| `staged-leak-scan: gitleaks が PATH に無いので、固定のバージョン <固定の版> を <置く先> に置く` | Linux の x86_64 か aarch64 での初めての commit で出る。取得とチェックサムの照合が通れば、そのまま検査が動く。することは無い |
| `staged-leak-scan: gitleaks を自動で置けなかった` | 取得かチェックサムの照合に失敗した。理由は前の行に出る。ネットワークを確かめて commit し直すか、続く入れ方の行に従う。`<置く先> に置けない` と出たら、そのディレクトリを消して commit し直す |
| `staged-leak-scan: gitleaks が PATH に無い`・`gitleaks の隣（…）に gitleaks.default.toml が無い`・`tomllib を読み込める python3（3.11 以上）が無い` と、`…の入れ方:` の行 | 検査の道具が足りない。足りないものはすべて 1 回で出る。Python の行は、`python3` にも `PATH` の `python3.<番号>` にも 3.11 以上が無いときだけ出る。入れ方の行に従って入れてから commit し直す |
| `staged-leak-scan: gitleaks <手元の版> は固定のバージョン <固定の版> と違う…` | 警告で、commit は止まらない。当たり方が Pull Request の検査とずれることがあるので、固定の版へそろえる |
| `staged-leak-scan: 規則のファイルを index から読めない: <規則のパス>` | `.gitleaks.toml` か `tools/checks/gitleaks-default.toml` をステージで消した。戻して commit し直す |
| `staged-leak-scan: ステージした変更を読めない`・`ステージした内容を書き出せない` | index が壊れているか、一時のディレクトリ（`$TMPDIR`、無ければ `/tmp`）に空きが無い。git の状態か空きを直して commit し直す |
| `pre-commit: 手元の検査の本体が無い: <パス>` | `.githooks` があり、本体の無い古いコミットを取り出している。正しいブランチへ切り替える |

gitleaks は、Linux の x86_64（WSL2 を含む）と aarch64（arm64）では手で入れなくてよい。`PATH` に無ければ、commit のときに検査が固定の版を `~/.cache/nd-factory/gitleaks/<linux_x64 か linux_arm64>/<版>` に置き、次からはそれを使う。自動で置けないときは、`tools/checks/install-gitleaks.sh <置く先>`（置く先は、好きなディレクトリ）で置き、置く先を `PATH` に足す。

自動で置かない環境では、手で入れる。macOS（arm64・x86_64）は、gitleaks のリリースから手元に合う `gitleaks_<版>_darwin_<arm64 か x64>.tar.gz` と `gitleaks_<版>_checksums.txt` を取ってチェックサムを照合し、`gitleaks` を取り出す。同じタグの `config/gitleaks.toml` を、`gitleaks.default.toml` の名前で `gitleaks` と同じディレクトリに置き、そのディレクトリを `PATH` に足す。それ以外の OS と CPU では手元の検査が動かないので、WSL2 か Linux か macOS で commit する。

急ぐときは `git commit --no-verify` で検査を飛ばせるが、当たりのある内容は Pull Request の `leak-check` で止まり、途中のコミットを書き直すための承認が要る。飛ばす前に、当たりが正当かを確かめる。

## 秘密を変える手順

1. 公開のリポジトリの環境 `leak-scan` の秘密 `LEAK_CHECK_PATTERN` を、新しい正規表現にする
2. 今の main の先頭の SHA（`gh api repos/devbasex/nd-factory/commits/main --jq .sha`）への push で動いた `leak-check-push` の実行を選ぶ。秘密を変える前に始まっていれば、終わるのを待ってから `gh run rerun <実行の ID>` で再実行する。前に始まった試行は、前の秘密で動いているためである
3. 秘密を変えた後に始まった試行が成功し、`leak-scan-secret: nd-real-value: 0 件` の行が `dir` と `git` の分の 2 つ出ていることを確かめる。`leak-scan-secret: nd-real-value:` で始まる行には、探したコミットの数か、すべて探したことが出る。変えた後の初めての検査なら、数は到達できるコミットの数と同じになる。当たりがあれば、下の「当たりの場所を手元で引く」で場所を引く

`leak-check-push` は、push のたびに今の木のすべてと、履歴のうち同じ規則で探し終えた記録の無いコミットを探す。秘密を変えると前の記録は使われず、全履歴を探し直す。前のコミットを 1 つずつ探し直す必要は無い。

「今の木と履歴のコミットを探す」が 25 分で打ち切られて失敗したときは、当たりではなく、探し終えていないだけのことがある。終えた所までは記録に残るので、同じ実行を再実行すると続きから探す。成功するまで繰り返す。

## 当たりの場所を手元で引く

`leak-check-push` の記録には、実際の値の当たりの場所を出さない。持ち主は、その実行が探したコミットを手元で探し直してファイルを特定する。main は記録を確かめる間にも進むので、main の先頭では探さない。

1. 対象の `leak-check-push` の実行の `head_sha`（`gh api repos/devbasex/nd-factory/actions/runs/<実行の ID> --jq .head_sha`）を控える
2. そのコミットを、下の「main のコミットを手元で探し直す」で、`--details` を付けて探す。いつもの作業ディレクトリでは探さない。未追跡のファイルや別の版の gitleaks が混ざり、CI が出した当たりを引けなかったり、関係の無いファイルを当たりと取り違えたりするためである
3. 実行の後に環境 `leak-scan` の秘密を変えていた場合は、手元で渡す秘密が当時と同じ規則で探せるかを確かめる。同じ規則で探せなければ、元の当たりを引けないことがある
4. 出た実際のファイルの名前と行を、記録の当たりの規則と件数と突き合わせる。**`--details` の出力は手元の端末にだけ出し、記録・Issue・Pull Request に貼らない。当たりの理由を公開の Pull Request に書かない。**
5. 実際の値なら、公開の履歴に残るので、値そのものを取り替える

### main のコミットを手元で探し直す

1 つのコミットを、`leak-check-push` と同じ範囲と同じ設定の組み方で手元で探し直す。探す範囲は、そのコミットの木と、そのコミットから到達できる全履歴である。CI は探し終えた記録のあるコミットを省くが、手元では記録を使わず（`--record` を渡さない）、すべて探す。記録したコミットには当たりが無いので、結果は同じになる。設定は、そのコミットの設定と、そのコミットが固定した gitleaks の版を使う。上の手順 2 と、「正当な当たりを規則単位で外す」の表で使う。いつもの作業ディレクトリでは探さない。

当たりが無いかの判断は、`leak-check-push` と同じ `--count-only` で行う。ファイルの特定に使う `--details` は、設定の組み方が `leak-check-push` と違うので、合否の判断に使わない。

| 付ける引数 | 設定の組み方 | 使う場面 |
| --- | --- | --- |
| `--count-only`（`leak-check-push` と同じ） | 既定の規則・`.gitleaks.toml`・`nd-real-value` だけの設定で、1 回ずつ別々に探す | 当たりが無いかの判断 |
| `--details` | 既定の規則と、`.gitleaks.toml` を読み込んで（`[extend]`）`nd-real-value` を足した設定で探す | 当たりのファイルの特定。`.gitleaks.toml` を読み込むので、その内容によっては `--count-only` と結果が変わることがある |

1. 探すコミットの SHA を控える（以後「対象のコミット」）
2. 新しい空のディレクトリに公開のリポジトリを複製し（`git clone https://github.com/devbasex/nd-factory.git <空のディレクトリ>`）、そこへ移る。対象のコミットが main に無いとき（Pull Request のマージコミット）は、`git fetch origin refs/pull/<番号>/merge` で取り込む
3. `git checkout --detach <対象のコミット>` でチェックアウトし、`git rev-parse HEAD` が対象のコミットと同じこと、`git status --porcelain` が何も出さないことを確かめる
4. 対象のコミットがまだ main に無いときは、秘密を渡す前に、「[秘密を受けて動くコードと設定の一覧](../nd-factory/detail/leak-check.md#秘密を受けて動くコードと設定の一覧)」のスクリプトと設定を、差分だけでなく全体を読み、秘密を外へ送る処理や、ほかのファイルを動かす処理が無いことを確かめる。秘密を受けて動くのは、このチェックアウトのスクリプトだからである。`install-gitleaks.sh` を少しでも変えるコミット（版だけでなく、取得先や取得の処理を変えるものも含む）では、対象のコミットの `install-gitleaks.sh` が取る配布物とチェックサムのファイルが gitleaks の公式の配布（`github.com/gitleaks/gitleaks` の Releases）の同じ版のもので、取った配布物を照合してから取り出すことも確かめてから打つ。main の `ci.yml` の値とは照らし合わせない（`ci.yml` は `install-gitleaks.sh` を呼ぶだけで、版を持たない）
5. このチェックアウトの `install-gitleaks.sh` で gitleaks を置き、置いた先を `PATH` の先頭に足す。`install-gitleaks.sh` が失敗したら（取得・チェックサムの確かめ・取り出しの失敗。終了コードが `0` でない）、先へ進まない。続けて、`command -v gitleaks` が今回置いた先の `gitleaks` を指すことと、`gitleaks version` が `install-gitleaks.sh` の `GITLEAKS_VERSION` と同じことを確かめる。版の番号だけでは、前から入っていた同じ版の gitleaks と見分けられないためである

   ```bash
   dest="<作業用の空のディレクトリ>/gitleaks"
   GITHUB_PATH= tools/checks/install-gitleaks.sh "$dest"; echo "終了コード: $?"   # 0 でなければ先へ進まない
   export PATH="$(cd "$dest" && pwd -P):$PATH"
   command -v gitleaks   # "$dest" の絶対パスの下の gitleaks であること
   gitleaks version
   ```
6. 秘密を `LEAK_CHECK_PATTERN` に、`LEAK_CHECK_REQUIRE_PATTERN=1` を渡し、`dir` と `git` の探しを順に打つ。それぞれの直後に、探しの名前と終了コードを表示する。表示の行が出なかった探しは、打たれていないものとして扱う

   ```bash
   tools/checks/leak-scan-secret.sh dir --count-only
   echo "dir の終了コード: $?"
   tools/checks/leak-scan-secret.sh git --count-only
   echo "git の終了コード: $?"
   ```
7. 両方の終了コードが `0` のときだけ、当たりが無いと判断する。片方でも `0` でなければ、当たりか失敗が残っている
8. 当たりの場所を引くときは、`--count-only` を外し、両方を `--details` を付けて打ち直す。この結果は場所の特定にだけ使い、手順 7 の判断を置き換えない。`--details` で元の当たりを特定できなければ、下の「件数だけの探しと同じ組み方で場所を引く」で引く

### 件数だけの探しと同じ組み方で場所を引く

`--details` で元の当たりを特定できないときは、`--count-only` と同じ規則の組み方のまま、ファイルの名前を出して探す。`--details` は `nd-real-value` を `.gitleaks.toml` に重ねて探すので、`.gitleaks.toml` の内容によっては、`nd-real-value` だけで探した `--count-only` の当たりが再現しないことがある。たとえば `.gitleaks.toml` に全体の許可（最上位の `[[allowlists]]`）があれば、`--details` ではその許可が効き、`--count-only` では効かない。`leak-scan-secret.sh` は `--count-only` と `--details` を同時に受けないので、`leak-scan.sh` を直に打つ。

元の探しと同じチェックアウト（「main のコミットを手元で探し直す」の手順 3〜5 で用意したもの）で、同じ規則の組み方・対象・gitleaks の版のまま探す。既定の規則か `.gitleaks.toml` の当たりは、`--details` で同じ組み方のまま引けるので、この手順は `nd-real-value` の当たりにだけ使う。

1. そのチェックアウトの根で、元の探しで `PATH` の先頭に足した gitleaks のディレクトリを、もう一度 `PATH` の先頭に足し、`command -v gitleaks` がそのディレクトリの中の `gitleaks` を指すことを確かめる
2. 秘密を `LEAK_CHECK_PATTERN` に入れ、探す木の外の新しい空のディレクトリに、`nd-real-value` だけの設定を書く。中身は `leak-scan-secret.sh` が `--count-only` で組む設定と同じである。書いたら、秘密を環境から消す。gitleaks に秘密を渡さないためである。秘密に `'''` か改行が含まれていれば、元の探しも失敗しているので、この手順は使わない

   ```bash
   work="$(mktemp -d)"
   printf '[[rules]]\nid = "nd-real-value"\ndescription = "秘密 LEAK_CHECK_PATTERN の実際の値"\nregex = '"'''%s'''"'\n' "$LEAK_CHECK_PATTERN" >"$work/alone.toml"
   unset LEAK_CHECK_PATTERN
   ```
3. 同じ根で、`leak-scan.sh` に今の設定と `--paths` を渡して打つ。`--paths` を渡すと、実際のファイルの名前と gitleaks の出力が出る
   - `dir` の当たり: `tools/checks/leak-scan.sh dir "$work/alone.toml" --paths`
   - `git` の当たり: `tools/checks/leak-scan.sh git "$work/alone.toml" --paths`
4. 打ち終えたら、`rm -rf "$work"` で、秘密を書いた設定を消す
5. 出力は、「当たりの場所を手元で引く」の手順 4 のとおり、手元の端末にだけ出す。この結果は場所の特定にだけ使い、当たり無しや失敗の解消の判断には使わない

## 正当な当たりを規則単位で外す

正当な当たり（誤検知）は、当てた規則の `[[rules.allowlists]]` で外す。Pull Request の `leak-check` はその Pull Request の設定で探すので、許可と対象を同じ Pull Request に入れてよい。

1. 当たりの場所を手元で引き（上の「当たりの場所を手元で引く」）、正当な当たりかを判断する
2. 当てた規則の `[[rules.allowlists]]`（`.gitleaks.toml` か `tools/checks/gitleaks-default.toml`）に、理由を添えて許可を足す。許可の条件に実際の値を書かない
3. レビューして、NDF にマージさせる。許可は以後のすべての Pull Request と main への push の探しに効くので、広げすぎていないかをレビューで見る

対象が過去のコミットにあるときは、次のように扱う。

| 対象のある所 | 扱い |
| --- | --- |
| Pull Request の途中のコミットだけ | 上の手順のままでよい。規則単位の許可は、履歴の探しにも効く |
| main の木か履歴（規則か gitleaks の版を変えたために、前から在る内容に当たるようになった） | 規則・`tools/checks/gitleaks-default.toml`・gitleaks の版を変える Pull Request に、前から在る内容への許可を同じ Pull Request で入れる。公開の `leak-check` が探すのは、マージコミットの木と、分岐点から head までのコミットだけで、main の過去のコミットにだけ残る内容は探さない。そのため、規則を変える Pull Request は、マージの前に、その Pull Request のマージコミット（`refs/pull/<番号>/merge` の SHA）を、「当たりの場所を手元で引く」の「main のコミットを手元で探し直す」で探す。そのコミットの設定と gitleaks の版で、そのコミットから到達できる全履歴（main の過去のコミットを含む）と木を探すことになる。手元の `main` に切り替えて探すと、変更前の設定で探すことになる。探さずにマージすると、マージ後の `leak-check-push` で初めて当たりに気付く。|
| 実際の値の規則 `nd-real-value` の当たり | 許可を足せない（規則は秘密の中にあり、`[[rules.allowlists]]` を持たない）。誤検知なら、「秘密を変える手順」で秘密の正規表現を直す。実際の値なら、「当たりの場所を手元で引く」の手順 4・5 のとおりに扱う |

## 振る舞いの変化

- `leak-check-push` は、同じ規則で探し終えたコミットを次の回から探さなくなった。規則・秘密・gitleaks のどれかを変えた後の初めての検査は、これまでどおり全履歴を探すので長くかかる
- main への push で、gitleaks の設定の結合のテスト（`npm run test:integration -- leak-scan`）を打たなくなった。結合のテストは Pull Request の `leak-check` で打つ。環境 `leak-scan` を持つ `leak-check-push` では依存の導入の処理を動かさないためである
- Pull Request の `leak-check` は、秘密が空でも、同じリポジトリのブランチの Pull Request で落ちなくなった。実際の値の規則では、マージの後の `leak-check-push` が探す
- main への push の `nd-real-value` の当たりは、件数の行だけになった。場所は「当たりの場所を手元で引く」で引く
- main の定期と手動の `ci` でも、`leak-check-push` を流すようになった（#2990）。続けてマージして push ごとの実行が取り消されても、リリースのために選んだコミットに結果が残る。全体の `ci` の所要は、`leak-check-push` の長さまで延びることがある
- main への push で全体の `ci`（`ref-check` を含む）を流さなくなった（#1841）。main への push の漏れの検査は、これまでどおり `leak-check-push` が push ごとに行う。全体の `ci` は、main の 1 日 3 回の定期と手動で流す（[main の定期の全体の実行](../nd-factory/detail/ci-schedule.md#main-の定期の全体の実行)）
