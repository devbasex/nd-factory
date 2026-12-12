# 漏れの検査: 当たりを commit の時点の手元で止め、履歴に入れない（#474）

これまで漏れの検査は Pull Request と push の後にだけ動いていたので、作り物の値が当たると、途中のコミットを強制 push で書き直す必要があり、そのたびに持ち主の承認が要った。この設計では、git の pre-commit フックが、ステージした内容だけを Pull Request の検査と同じ 2 つの規則で `tools/checks/leak-scan.sh` に探させ、当たりがあれば commit を止める。フックは `npm ci` が設定する `core.hooksPath`（相対パス `.githooks`）で効かせ、clone 先と、その後に作った worktree の両方で働くようにする。採らなかった案は「決定の記録」に、フックを管理するライブラリと gitleaks 自身の pre-commit との比較は末尾の「外部の調査」にある。

省いた文書: スプリント実行計画（課題のまとまり 1）

省いた文書: 並列開発計画（レーン 1）

## 今の姿

何が起きたか・目的・受け入れ条件は要求仕様書（[requirements.md](./requirements.md)。要求の正）にある。この文書は「どう解くか」と「なぜその解き方か」だけを書く。

これまで、漏れの検査が動くのは commit が履歴に入った後だけだった。手を入れる位置は、commit を作る直前である。

```mermaid
graph TD
    A[人か AI が<br/>git add する] --> B[git commit]
    B --> C[手元の履歴に<br/>コミットが入る]
    C --> D[push と<br/>Pull Request]
    D --> E{Pull Request の<br/>leak-check}
    E -->|当たり| F[途中のコミットを書き直す<br/>強制 push と承認が要る]
    E -->|当たり無し| G[マージへ進む]
    B -. この設計で検査を足す位置 .-> X[commit の直前]
```

設計に要る今の構造は次のとおりである。

- **1 回の探し**: gitleaks の 1 回の探しは `leak-scan.sh` が受け持ち、本体（`tools/checks/leak_scan/`）へ渡していた。使い方は `tools/checks/leak-scan.sh <dir|git> <設定> [--range] [--report] [--paths]` である。終了コードは 0（当たり無し）・1（当たり、探し終えられない、`python3` が無いか 3.11 より古い）・2（引数の誤り、`.gitleaksignore` がある）である。`dir` は今のディレクトリの木を探し、`git` は履歴を探す。`git` の探しだけは Git 2.40 以上を求めていた
- **ファイルの名前の伏せ方**: `--paths` を渡さないと、当たりのファイルの名前を `file-<番号>` に替えて出していた。番号は、当たりのあったファイルだけを名前の順に並べた通し番号である（`leak_scan/main.py` の `conclude`）。CI の公開の記録にファイルの名前を出さないための扱いである
- **値を出さない仕組み**: gitleaks は `--redact=100` を付け、`--verbose` を付けずに起動していた（`leak_scan/gitleaks.py` の `run_gitleaks`）。`--paths` を渡しても、出るのはファイルの名前と行の番号と gitleaks の記録の行で、当たった値と行の残りは出ない
- **Pull Request の探し**: `.github/workflows/ci.yml` の `leak-check` は、チェックアウトの根で 2 つの探しを打っていた。`leak-scan.sh dir` と `leak-scan.sh git --range <分岐点>..<head>` である。どちらも、`tools/checks/gitleaks-default.toml` と `.gitleaks.toml` の 2 つの設定で打つ。設定のファイルを木の中の相対パスで渡すので、設定のファイル自身は探す対象から外れていた（`leak_scan/tree.py` の `is_excluded`）
- **gitleaks の置き方**: `leak-scan.sh` は `PATH` の `gitleaks` を使っていた。その隣の `gitleaks.default.toml` も使っていた（`leak_scan/gitleaks.py` の `default_config_path`）。両方を固定のバージョン 8.30.1 で、チェックサムを確かめて置くのは `tools/checks/install-gitleaks.sh` だけだった。このスクリプトが取るのは、Linux の x64 向けの実行ファイルだけだった
- **フック**: リポジトリに `.githooks` は無く、この作業場所の `core.hooksPath` は未設定だった（`git config --get core.hooksPath` の結果は空）
- **`npm ci` が動く場所**: 次の 3 つである。手元の clone 先と worktree。GitHub Actions のジョブ（`ci.yml` の 6 か所と `ndf-contract.yml`）。反映のパイプラインのビルド（`infra/lib/pipeline-stack.ts`。ソースの取り出しに `codeBuildCloneOutput` を設定しておらず、git の履歴を持たない）。漏れの検査のジョブは、探しを終えてから `npm ci` を打っていた
- **AI の作業環境**: この作業場所は Linux の aarch64 で、`gitleaks` が無かった（`uname -sm` は `Linux aarch64`、`which gitleaks` は空）。`python3` は 3.14、`git` は 2.53 だった

## 文脈と制約

- 「秘密を受けて動くコードと設定の一覧」の 8 件は変えない（受け入れ条件 4）。一覧には、`leak-scan.sh`・`install-gitleaks.sh`・`leak_scan/` 以下・`.gitleaks.toml`・`tools/checks/gitleaks-default.toml` などが入る。手元の検査は `leak-scan.sh` を今の引数と終了コードのまま使う（要求の前提 2）
- 手元の検査は秘密を受け取らない。環境に `LEAK_CHECK_PATTERN` があっても使わない（受け入れ条件 9）
- 手元のマシンは macOS（Apple Silicon）・Windows の上の WSL2・EC2 などの Linux である（MVV の Value 18）。macOS の標準の bash は 3.2 で、GNU でないコマンド（BSD のコマンド）が入っている
- `npm ci` はどこでも失敗させない。git の無い反映のパイプラインのビルドと、GitHub Actions を含む（受け入れ条件 10）
- 利用者がすでに設定した `core.hooksPath` は上書きしない（受け入れ条件 11）
- 手元の検査は当たりを早く止める手段で、最後の関門は Pull Request の検査のままにする。`--no-verify` で飛ばす操作は禁じない（要求の「含まない」）
- 承認の工程は足さない

## 解き方の全体像

この設計では、`npm ci` が clone 先の git の設定へ `core.hooksPath=.githooks` を 1 回だけ書く。以後の `git commit` のたびに、git が作業ツリーの `.githooks/pre-commit` を起動する。

```mermaid
graph TD
    subgraph 準備["npm ci のとき（clone ごとに 1 回）"]
        N[prepare] --> H[フックの設定のスクリプト]
        H --> CFG[core.hooksPath を<br/>.githooks にする]
    end
    subgraph 検査["git commit のたび"]
        P[.githooks/pre-commit] --> S[手元の検査の本体]
        S --> T[ステージした内容を<br/>一時ディレクトリへ書き出す]
        T --> L[leak-scan.sh dir を<br/>2 つの規則で起動する]
        L --> R{当たりか<br/>失敗がある?}
        R -->|ある| STOP[commit を止める]
        R -->|無い| OK[commit を作る]
    end
    CFG -. 相対パスなので<br/>worktree ごとに解決 .-> P
```

この設計では、次の形にする。

- 当たりを commit の前に止めるので、当たりが履歴に入らず、強制 push とその承認が要らなくなる
- 探すのはステージした追加・変更のファイルの中身だけにし、Pull Request の `dir` の探しと同じく、ファイル全体を同じ 2 つの規則で探す。規則のファイルも、ステージした内容から読む
- 当たりの表示は `leak-scan.sh --paths` の行をそのまま使い、規則の名前とファイルの名前と行の番号を出す。値と行の残りは、`leak-scan.sh` が出さない
- ツールが足りない手元では、足りないツールをすべて並べ、OS と CPU に合わせた入れ方を出して止める
- `core.hooksPath` は相対パスで書く。相対パスは git がフックを起動する作業ツリーの根から解決されるので、後から作った worktree でも、その worktree の `.githooks` が動く
- `core.hooksPath` がすでに設定されている手元と、フックのディレクトリに既存のフックがある手元では、`npm ci` は設定を書かず、手順を案内する（決定 7）。前から pre-commit フックを使っていた人は、案内に従い、前からのフックを元の場所に置いたまま `core.hooksPath` を `.githooks` にする。すると、`.githooks/pre-commit` が前からの pre-commit と手元の検査の両方を起動する。どちらかが失敗すれば commit を止める（決定 8）

## 構成要素

この設計で作る要素と、使うが変えない要素は次のとおりである。分け方の理由は、決定 2（フックを置く手段）と決定 3（探し方）にある。

| 要素 | 責務 |
| --- | --- |
| フックの起点（`.githooks/pre-commit`。新設） | git が commit の前に起動する。前から使っていた pre-commit（つなぐ先）があれば先に起動し、次にフックと同じ作業ツリーにある手元の検査の本体を起動する。どちらかが 0 以外で終われば 1 を返す。ほかの処理は持たない |
| 手元の検査の本体（`tools/checks/staged-leak-scan.sh`。新設） | ステージした追加・変更の一覧を作る。ツールを調べて足りなければ入れ方を出す。ステージした内容と規則のファイルを一時ディレクトリへ書き出し、`leak-scan.sh dir` を 2 つの規則で起動し、結果を出して終了コードを決める |
| フックの設定のスクリプト（`tools/checks/src/hooks-path.ts`。新設） | `core.hooksPath` を、未設定で既存のフックが無いときだけ `.githooks` にする。どの場合も終了コード 0 で終える |
| ルートの `package.json` の `prepare`（変更） | `npm ci` と引数なしの `npm install` のたびに、フックの設定のスクリプトを起動する |
| `tools/checks/leak-scan.sh` と `tools/checks/leak_scan/`（変えない） | 書き出した木を `dir` で探し、当たりと失敗を出して終了コードを返す |
| `tools/checks/install-gitleaks.sh`（変えない） | gitleaks のバージョンの定数 `GITLEAKS_VERSION` を持つ。手元の検査の本体は、この定数を読んで、バージョンの比較と入れ方の案内に使う |

```mermaid
graph TD
    subgraph 新設["この設計で作るもの"]
        HOOK[フックの起点]
        BODY[手元の検査の本体]
        SET[フックの設定のスクリプト]
    end
    subgraph 既存["変えないもの"]
        SCAN[leak-scan.sh と本体]
        INST[install-gitleaks.sh]
        RULE[2 つの規則のファイル]
    end
    PKG[package.json の prepare] --> SET
    HOOK --> BODY
    BODY -->|dir で起動| SCAN
    BODY -. バージョンの定数を読む .-> INST
    BODY -. ステージした内容から読む .-> RULE
```

## 入出力のコントラクト

この設計では、2 つのコマンドの入出力を新しく決める。どちらも利用者が直に打つものではなく、git と npm が起動する。

### 手元の検査（pre-commit フック）

| 項目 | 内容 |
| --- | --- |
| 名前 | `.githooks/pre-commit`（git が起動する）。本体は `tools/checks/staged-leak-scan.sh` |
| 入力 | 引数は無い。git が環境変数 `GIT_INDEX_FILE` などで示す index から、ステージした内容を読む。`git commit -a` やパスを渡した commit では、git が作った一時の index になる。今のディレクトリは作業ツリーの根である（githooks の決まり）。`gitleaks` と `python3` は `PATH` から探す。`LEAK_CHECK_PATTERN` は読まない |
| 出力（通すとき） | 終了コード 0。何も出さない。gitleaks のバージョンが固定のバージョンと違うときだけ、警告の 1 行を標準エラーへ出す |
| 出力（止めるとき） | 終了コード 1。標準エラーへ、`leak-scan.sh` が出した行（`leak-scan: 当たり <規則> <パス>:<行>` と失敗の行）をそのまま出し、最後に、止めた理由と次にすることを `staged-leak-scan:` で始まる行で出す。当たった値と行の残りは出さない |
| 失敗の形 | 1 で止める場合: 当たりがある。ツールが足りない。ステージした内容か規則のファイルを書き出せない。`leak-scan.sh` が 1 か 2 で終わった（当たりが無くても止める） |
| 互換性 | 新設。`git commit` の結果が変わり、当たりのある変更と、ツールの足りない手元の commit が止まる。`--no-verify` で飛ばせる |

ツールが足りないときは、足りないものをすべて 1 回で出す。出す入れ方は次のとおりである。`<バージョン>` は `install-gitleaks.sh` の `GITLEAKS_VERSION` から読む。

| 足りないもの | 手元 | 出す入れ方 |
| --- | --- | --- |
| `gitleaks`、またはその隣の `gitleaks.default.toml` | Linux の x86_64（WSL2 を含む） | `tools/checks/install-gitleaks.sh <置く先>` を打ち、置く先を `PATH` に足す |
| 同上 | macOS（arm64・x86_64）と Linux の arm64 | GitHub の gitleaks のリリース v`<バージョン>` から、手元に合う `gitleaks_<バージョン>_<darwin か linux>_<arm64 か x64>.tar.gz` と `gitleaks_<バージョン>_checksums.txt` を取り、チェックサムを照合してから `gitleaks` を取り出す。同じタグの `config/gitleaks.toml` を `gitleaks.default.toml` の名前で同じディレクトリに置き、そのディレクトリを `PATH` に足す |
| 同上 | 上のどれでもない | 手元の検査がその OS と CPU に対応していないことと、WSL2 か Linux か macOS で commit することを出す |
| `tomllib` を読み込める `python3`（3.11 以上） | macOS | Homebrew か python.org の配布で 3.11 以上を入れ、`python3` の名前で起動できるようにする |
| 同上 | Linux | 配布のパッケージか pyenv で 3.11 以上を入れ、`python3` の名前で起動できるようにする |

#### 前から使っていた pre-commit とのつなぎ

フックの起点は、前から使っていた pre-commit（以下「つなぐ先」）と手元の検査の両方を起動し、どちらかが失敗すれば commit を止める。前からのフックを `.githooks` へ移すと、新設の `.githooks/pre-commit` と同じ名前になり、どちらかが消える。この設計では、前からのフックは元の場所に置いたままにし、フックの起点から呼ぶ。

| 項目 | 内容 |
| --- | --- |
| つなぐ先の場所 | git の設定 `leakcheck.chainedHooksPath` があれば、そのディレクトリの `pre-commit`。設定は `git config --path --get` で読み、`core.hooksPath` と同じく `~/` をホームのディレクトリへ展開する（[git-config の pathname 型](https://git-scm.com/docs/git-config)）。相対パスは、git と同じく作業ツリーの根から解決する。設定が無ければ、共有の git ディレクトリのフックのディレクトリにある `pre-commit`（`$(git rev-parse --git-common-dir)/hooks/pre-commit`）。`git rev-parse --git-path hooks` は `core.hooksPath` を返すので使わない |
| 起動する条件 | つなぐ先が実行できるファイルのときだけ起動する（git が実行できないフックを飛ばすのと同じ扱い）。つなぐ先が `.githooks/pre-commit` 自身を指すときは起動しない |
| 起動の仕方 | 引数・標準入力・環境変数（`GIT_INDEX_FILE` など）を、git から受けたまま渡す。標準出力と標準エラーもそのまま出す |
| 順番 | つなぐ先を先に起動し、その終了コードによらず、次に手元の検査の本体を起動する。つなぐ先が整形などで index を書き換えても、commit に入る最後の index を手元の検査が探すためである |
| 終了コード | 2 つとも 0 なら 0。どちらかが 0 以外なら 1 |
| 対象のフック | pre-commit だけをつなぐ。前から使っていた commit-msg・pre-push などのフックは、`core.hooksPath` を `.githooks` にすると動かなくなる。フックの設定のスクリプトの案内で、そのことを出す |

### フックの設定のスクリプト

| 項目 | 内容 |
| --- | --- |
| 名前 | `node tools/checks/src/hooks-path.ts`（ルートの `package.json` の `prepare` が起動する） |
| 入力 | 引数は無い。今のディレクトリ（パッケージの根）。git の `core.hooksPath` の有効な値（global の設定を含む）と、フックのディレクトリ（`git rev-parse --git-path hooks`）の中身を読む |
| 出力 | 標準出力へ、下の表の行を出す |
| 失敗の形 | 常に終了コード 0。想定外の失敗でも、手元の検査が動かないことを 1 行出して 0 で終える |
| 互換性 | 新設。clone 先の git の設定（worktree と共有する `.git/config`）に `core.hooksPath=.githooks` が足される |

| 状態 | 振る舞い |
| --- | --- |
| `git` が無い、または今のディレクトリが git の作業ツリーの中でない | 何も書かない。手元の検査を設定しなかった理由を 1 行出す |
| `core.hooksPath` が `.githooks` | 何も書かず、何も出さない |
| `core.hooksPath` が別の値 | 上書きしない。手元の検査が動かないことと、使うときの手順を出す。手順は、`git config --local leakcheck.chainedHooksPath <今の値>` を打ってから `git config --local core.hooksPath .githooks` を打つことである。今のフックは元の場所に置いたままでよい。あわせて、次の 2 点も案内に出す。今の値のディレクトリにある `pre-commit` は、フックの起点が先に起動する。それ以外のフックは動かなくなる |
| 未設定で、フックのディレクトリに `.sample` で終わらないファイルがある | 書かない。既存のフックの名前と、使うときの手順を出す。手順は、既存のフックを元の場所に置いたまま `git config --local core.hooksPath .githooks` を打つことである。あわせて、次の 2 点も案内に出す。既存の `pre-commit` は、フックの起点が先に起動する。それ以外のフックは動かなくなる |
| 未設定で、上のどれにも当たらない | `git config --local core.hooksPath .githooks` を打ち、設定したことを 1 行出す |

## 処理の流れ

手元の検査の本体は、次の順に進む。要求のドメインイベントでは、E2（commit を要求した）からこの流れが始まり、E3（手元の検査が動いた）・E4（当たりが見つかった）・E5（commit が履歴に入った）に当たる。

```mermaid
graph TD
    A[git commit から<br/>フックが起動] --> B{ステージした<br/>追加・変更がある?}
    B -->|無い 削除だけ| PASS[0 で通す]
    B -->|ある| C{ツールが<br/>そろっている?}
    C -->|足りない| S1[足りないツールと<br/>入れ方を出して 1]
    C -->|そろっている| D[ステージした内容と<br/>規則を書き出す]
    D -->|失敗| S2[理由を出して 1]
    D --> E[leak-scan.sh dir を<br/>規則ごとに 1 回ずつ]
    E --> F{2 回とも 0?}
    F -->|はい| PASS
    F -->|いいえ| S3[当たりか失敗の行と<br/>次にすることを出して 1]
```

この図には、`npm ci` のときに動くフックの設定のスクリプトと `prepare` を描かない（振る舞いは「フックの設定のスクリプト」の表）。定数を読むだけの `install-gitleaks.sh` も描かない。フックの起点は、図の最初の「フックが起動」に含む。フックの起点がつなぐ先を起動してから本体を起動する順番は、「前から使っていた pre-commit とのつなぎ」の表にある。

この設計で各ステップが守ることは次のとおりである。

- **対象の一覧**: ステージした変更のうち、削除を除く追加・変更・型の変更のファイルを、名前の変更を追加として数えて一覧にする。一覧が空なら、ツールを調べる前に 0 で通す（受け入れ条件 8）
- **ツールの調べ**: `PATH` の `gitleaks`、その隣の `gitleaks.default.toml`、`tomllib` を読み込める `python3` を調べる。gitleaks のバージョンが `GITLEAKS_VERSION` と違えば、警告を出して続ける（決定 6）
- **書き出し**: 一時ディレクトリを `mktemp -d` で作り、終わったら（途中で止まったときも）消す。その下の木に、対象のファイルを index の中身のまま書き出す。smudge のフィルタと改行の変換は通さない。シンボリックリンクはリンクとして作り、サブモジュールは書き出さない
- **規則のファイル**: 2 つの規則のファイルは index から読む。そのファイル自身がステージした対象なら、書き出した木の中のものを相対パスで渡し、CI と同じく自分自身を探さないようにする。対象でなければ、木の外に書き出して渡す（決定 4）
- **探し**: 書き出した木を今のディレクトリにして、`leak-scan.sh dir <規則> --paths` を規則ごとに 1 回ずつ起動する。1 回目が 0 でなくても 2 回目を起動し、当たりをまとめて出す。起動の前に、git が渡した環境変数（`git rev-parse --local-env-vars` の一覧）と `LEAK_CHECK_PATTERN` を外す。書き出した木は、git のリポジトリでないただのディレクトリとして探させる

## 非機能の実現方式

| 大項目 | 要求の条件 | 実現方式 | 確かめ方 |
| --- | --- | --- | --- |
| 性能・拡張性 | 探すのはステージした変更だけで、リポジトリ全体の木と履歴を探さない（受け入れ条件 7） | ステージした追加・変更のファイルだけを書き出し、その木だけを `dir` で探す。履歴の探し（`git`）は使わない | 結合のテストで、ステージしていないファイルと変更していないファイルに当たりを置いても、commit が止まらないことを見る |
| 運用・保守性 | 手元の検査の規則は、Pull Request の `leak-check` と同じ 2 つのファイルだけを読む。規則を変えるときに、手元の検査の側を直す必要が無い | 本体は規則の中身を持たず、2 つのファイルを index から読んで `leak-scan.sh` に渡す。gitleaks のバージョンも `install-gitleaks.sh` の定数を読む | 結合のテストで、一時のリポジトリの `.gitleaks.toml` に足した規則に当たる値で commit が止まることを見る |
| 移行性 | どの手元でも、検査が動くか、動かせない理由と入れ方を案内して止まる | ツールを起動の前に調べ、`uname -s` と `uname -m` に合わせた入れ方を出す。本体は bash 3.2 で動く書き方にし（`mapfile` と連想配列を使わない）、GNU のコマンドにしか無いオプションを使わない | 結合のテストで、`PATH` から gitleaks を外したときの出力を見る。macOS での動きは「未確認のまま残ること」に置く |
| セキュリティ | 当たった値と、当たった行の残りを、端末の出力・ログ・報告に出さない。秘密を受けない | 本体は当たった中身を読まず、`leak-scan.sh` の行（値を伏せた行）だけを出す。`LEAK_CHECK_PATTERN` を外して起動する。一時ディレクトリは `mktemp -d`（持ち主だけが読める）で作り、終わりに消す | 結合のテストで、出力に当たった値と行の残りが無いこと、`LEAK_CHECK_PATTERN` を置いても結果が変わらないことを見る |

## 決定の記録

### 決定 1: 当たりを履歴に入る前に止めるため、git の pre-commit フックで手元の検査を動かす

- 質問: 手元の検査を、commit・push・サーバーのどの時点で動かすか
- 選んだ案: git の pre-commit フック（`.githooks/pre-commit`）で、commit を作る前に動かす
- 理由: pre-commit フックが 0 以外で終わると、git は commit を作らずに止まる（STD2）。当たりが履歴に入らないので、値を直してステージし直すだけで済み、履歴の書き直しが要らない。git の標準の仕組みなので、clone 先にも worktree にも同じ形で効く
- 採らなかった案: pre-push フックで push の前に止める（当たりはすでに手元の履歴に入っており、外すには手元で履歴を書き直す必要が残る）
- 採らなかった案: GitHub の push protection の独自の規則で止める（PRD2。push の時点で止まるので commit は手元の履歴に残る。規則を GitHub の設定にも持つことになり、2 つの規則のファイルと二重になる）
- 代償: commit のたびに gitleaks を 2 回起動する時間が掛かる。`--no-verify` で飛ばせるので、最後の関門にはならない
- 作り方: 標準に倣う
- 比べた候補: STD2 / PRD2
- 根拠: Value 7「混入は検査（漏れの検査・秘密の形の検査・境界の検査）で機械的に止める」・Value 1（MVV バージョン 5）。STD2

### 決定 2: 後から作った worktree でも動かし、利用者のフックを壊さないため、フックは自前のスクリプトで core.hooksPath の相対パスに置く

- 質問: フックをどう置き、どう git に効かせるか。フックを管理するライブラリを使うか
- 選んだ案: フックの起点をリポジトリの `.githooks/pre-commit` に置く。`core.hooksPath` に相対パス `.githooks` を書くのは、自前の短いスクリプト（`tools/checks/src/hooks-path.ts`）である。ルートの `package.json` の `prepare` がこのスクリプトを起動する。スクリプトは Node で書き、依存を足さない
- 理由: 相対の `core.hooksPath` は、フックを起動する作業ツリーの根から解決される（STD1）。この作業環境の git 2.53.0 で、一時のリポジトリに相対の `core.hooksPath` を設定し、その後に worktree を作った。その worktree でも、worktree の `.githooks/pre-commit` が動くことを確認した。`.githooks` の無いブランチの worktree では、フックは動かずに commit が通った。`npm ci` は `prepare` を起動する（STD3）。フックがすることは、前からの pre-commit を 1 つ呼ぶことと、手元の検査を呼ぶこと（決定 8）だけで、ライブラリの機能（複数のフックの並列実行など）は要らない
- 採らなかった案: husky を使う（LIB1。`core.hooksPath` を既存の値を見ずに上書きし、受け入れ条件 11 に合わない。フックの実体を `npm ci` が作る、git で追跡しない `.husky/_` に置くので、後から作った worktree には実体が無く、受け入れ条件 3 に合わない）
- 採らなかった案: simple-git-hooks を使う（LIB2。フックのディレクトリの `pre-commit` を上書きし、利用者が置いたフックを消す）
- 採らなかった案: lefthook を使う（LIB3。手元の OS ごとの実行ファイルの依存が 1 つのフックのために増える。既存の `core.hooksPath` の扱いは確認できなかった）
- 採らなかった案: pre-commit（Python のフレームワーク）を使う（LIB4。手元ごとに別に入れて `pre-commit install` を打つ必要があり、`npm ci` だけでは動かない。`core.hooksPath` が設定済みだと入れるのを拒む）
- 代償: フックの設定のスクリプトと、その結合のテストを自分で保守する
- 作り方: 自前で作る・標準に倣う
- 比べた候補: STD1 / STD3 / LIB1 / LIB2 / LIB3 / LIB4
- 根拠: Value 15・Value 17・Value 18（MVV バージョン 5）。STD1・LIB1

### 決定 3: Pull Request の検査と同じ当たり方にするため、ステージした内容を書き出して leak-scan.sh dir でファイル全体を探す

- 質問: ステージした変更を、どのツールで、どの範囲（追加の行だけか、ファイル全体か）で探すか
- 選んだ案: ステージした追加・変更のファイルを index の中身のまま一時ディレクトリへ書き出し、`leak-scan.sh dir` でファイル全体を探す
- 理由: `leak-scan.sh` を通すと、次の 2 つの処理が Pull Request の探しと同じに効く。値の行の `gitleaks:allow` と `.gitleaksignore` を効かなくする処理と、gitleaks が飛ばしたファイルとアーカイブの探し直しである。ファイル全体を探すと、パスで当てる規則と、複数行にまたがる規則（秘密鍵など）も、Pull Request の `dir` の探しと同じに当たる。`dir` の探しは Git のバージョンを求めないので、手元の git が 2.40 より古くても動く
- 採らなかった案: gitleaks の `git --pre-commit --staged` を直に使う（PRD1。`leak-scan.sh` の除外を効かなくする処理と探し直しを通らず、Pull Request の探しと当たり方がずれる。gitleaks が配る設定は `--verbose` を付け、当たった行の残りを出す）
- 採らなかった案: ステージした内容から仮のコミットを作り、`leak-scan.sh git --range` で追加の行だけを探す（リポジトリに使わないコミットのオブジェクトを commit のたびに足す。Git 2.40 以上を求める。変更したファイルに前からある当たりを見逃す）
- 採らなかった案: 作業ツリーのファイルをそのまま探す（ステージしていない変更と未追跡のファイルが入り、受け入れ条件 7 に合わない。作業ツリーでだけ値を消したファイルを見逃す）
- 代償: 同じブランチの前のコミットで入った当たりがファイルに残っていると、そのファイルを変えるたびに止まる。直すまで commit できない
- 作り方: 自前で作る
- 比べた候補: PRD1 / LIB5
- 根拠: Value 7・Value 13「同じ規則・定数・処理は 1 か所に置き、ほかから参照する」（MVV バージョン 5）。PRD1

### 決定 4: その commit に入る規則で探すため、規則のファイルはステージした内容から読む

- 質問: 2 つの規則のファイルを、作業ツリー・HEAD・ステージした内容のどれから読むか
- 選んだ案: ステージした内容（index）から読む。そのファイル自身がステージした対象なら、書き出した木の中のものを渡す
- 理由: 探す内容と規則が同じ時点のものになり、Pull Request の探しがそのコミットの規則で探すのと揃う。ステージした規則のファイルを木の中から渡すと、`leak-scan.sh` が CI と同じく設定のファイル自身を探さない
- 採らなかった案: 作業ツリーから読む（ステージしていない規則の変更で、commit の結果が変わる）
- 採らなかった案: HEAD から読む（規則と、それに合わせて直した値を同じ commit に入れると、古い規則で探して止まる）
- 代償: 規則を作業ツリーで直しただけでは手元の検査に効かず、ステージする必要がある
- 根拠: Value 13（MVV バージョン 5）

### 決定 5: どのファイルが当たったかを commit した人が分かるようにするため、leak-scan.sh に --paths を渡して出力をそのまま出す

- 質問: 当たりのファイルの名前を、値を出さずにどう出すか
- 選んだ案: `leak-scan.sh` に `--paths` を渡し、その出力を加工せずに標準エラーへ出す
- 理由: `--paths` を渡しても、gitleaks は `--redact=100` を付けて `--verbose` を付けずに起動される。出るのはファイルの名前・行の番号・gitleaks の記録の行で、当たった値と行の残りは出ない。ファイルの名前を伏せるのは CI の公開の記録に残さないためで、書いた人の手元の端末では要らない
- 採らなかった案: `--paths` を渡さずに、`file-<番号>` を実際の名前へ戻す（番号は当たりのあったファイルだけの通し番号で、当たりの無いファイルを含む書き出しの一覧からは戻せない）
- 採らなかった案: ファイルごとに `leak-scan.sh` を起動する（ファイルの数の 2 倍だけ gitleaks を起動し、commit が遅くなる）
- 代償: 手元の検査の出力をそのまま CI の記録に貼ると、ファイルの名前が公開される。手元の検査は手元の端末でだけ動くので、CI では起動しない
- 根拠: Value 7（MVV バージョン 5）

### 決定 6: ツールの足りない手元で黙って通さないため、起動の前にツールを調べ、手元に合う入れ方を出して止める

- 質問: ツールが足りない手元で、何を調べ、どう案内し、gitleaks のバージョンの違いを止めるか
- 選んだ案: 起動の前に `gitleaks`・その隣の `gitleaks.default.toml`・`tomllib` を読み込める `python3` を調べる。足りないものをすべて並べ、`uname -s` と `uname -m` に合う入れ方を出して止める。Linux の x86_64 では `install-gitleaks.sh` を案内し、macOS と Linux の arm64 ではリリースのアセットとチェックサムのファイルを取る手順を案内する。gitleaks のバージョンが違うときは警告を出して続ける
- 理由: `leak-scan.sh` だけに任せると、`gitleaks` が無いときは想定外の失敗として 1 で終わり、入れ方が分からない。`install-gitleaks.sh` は Linux の x64 向けの実行ファイルだけを取り、変えられない（受け入れ条件 4）。同じリリースに macOS と Linux の arm64 のアセットとチェックサムのファイルがある（LIB5）。バージョンの違いは、手元の当たりが CI とずれるだけで、最後の関門の Pull Request の検査は固定のバージョンで動く
- 採らなかった案: `install-gitleaks.sh` を OS ごとに分ける（一覧の 8 件に入り、この変更では変えられない）
- 採らなかった案: 足りないツールを手元の検査が自動で入れる（利用者の手元の環境を黙って変え、commit のたびに通信が起きる）
- 採らなかった案: gitleaks のバージョンが違えば止める（Homebrew の gitleaks を使う人がすべて止まり、得られるのは CI と同じ当たり方だけである）
- 代償: 「Python 3.11 以上」という条件が、`leak-scan.sh` と手元の検査の案内の 2 か所に書かれる。手元の検査は「`tomllib` を読み込めるか」で調べ、バージョンの番号では比べない
- 根拠: Value 7・Value 18（MVV バージョン 5）。LIB5

### 決定 7: 利用者のフックの設定を壊さないため、core.hooksPath は未設定で既存のフックが無いときだけ書き、ほかは案内に留める

- 質問: `npm ci` が `core.hooksPath` を書く条件と、書かないときの扱い（人に確認するか）
- 選んだ案: 有効な値（global を含む）が未設定で、フックのディレクトリに `.sample` で終わらないファイルが無いときだけ `--local` に書く。ほかの値があるときと、既存のフックがあるときは書かず、手元の検査が動かないことと使う手順を出す。人に確認しない
- 理由: `core.hooksPath` を書くと、git はフックのディレクトリ（`.git/hooks`）を読まなくなり、利用者が置いたフックが黙って動かなくなる。`npm ci` は対話しない場所（GitHub Actions・反映のパイプラインのビルド）でも動くので、確認を求めると止まる
- 採らなかった案: 人に確認する（対話しない `npm ci` が止まるか、確認を飛ばす分岐が要る）
- 採らなかった案: 既存の値やフックがあっても上書きする（利用者のフックが黙って動かなくなる）
- 採らなかった案: フックを `.git/hooks/pre-commit` へコピーする（既存の `pre-commit` を上書きする。リポジトリのフックを直すたびに `npm ci` を打ち直す必要がある）
- 代償: 既存のフックを持つ人の手元では、本人が手順を打つまで手元の検査が動かない。その間の当たりは Pull Request の検査が止める
- 根拠: Value 7・Value 18（MVV バージョン 5）

### 決定 8: 前からの pre-commit を残したまま手元の検査を足すため、フックの起点が前からの pre-commit を元の場所から呼び、両方の結果で止める

- 質問: 前から pre-commit フックを使っている人が手元の検査を足すとき、2 つの pre-commit をどう両方動かすか
- 選んだ案: 前からのフックは元の場所（フックのディレクトリか、前の `core.hooksPath` のディレクトリ）に置いたままにする。前の `core.hooksPath` は `leakcheck.chainedHooksPath` に控える。フックの起点が、前からの pre-commit を先に起動し、次に手元の検査を起動し、どちらかが失敗すれば 1 で止める（振る舞いは「前から使っていた pre-commit とのつなぎ」の表）
- 理由: 前からのフックを `.githooks` へ移すと、新設の `.githooks/pre-commit` と同じ名前になる。前からのフックで上書きすると手元の検査が消え、新設のほうを残すと前からの検査が動かない。元の場所から呼べば、どちらのファイルも書き換えずに済む。手元の検査を後にするのは、前からのフックが index を書き換えても、commit に入る中身を探すためである
- 採らなかった案: 前からのフックを `.githooks/pre-commit.local` などの別の名前で `.githooks` に置く（`.githooks` は git で追跡するディレクトリである。人ごとのフックが未追跡のファイルとして残り、誤って commit されうる。worktree ごとに置き直す必要もある）
- 採らなかった案: `.githooks` のフックをすべてつなぐ（commit-msg・pre-push などの起点を、手元の検査に要らないのに新設して保守することになる）
- 代償: pre-commit 以外の前からのフックは、`core.hooksPath` を `.githooks` にすると動かなくなる。その人は案内を読んで、手順を打つかを自分で決める
- 根拠: Value 7・Value 18（MVV バージョン 5）

## 影響と危険

- **働く範囲**: このリポジトリだけである。nd-factory の clone 先と、その worktree の `git commit` に効く。NDF が回す利用者のプロジェクトのリポジトリには効かない
- **プロジェクトごとに違うもの**: 無い。規則は既存の 2 つのファイルを、gitleaks のバージョンは `install-gitleaks.sh` を読む
- **当たるモード**: すべてのモードの commit に当たる。モードによらず、`git commit` のたびに動く

壊れうる箇所と扱いは次のとおりである。

| 壊れうる箇所 | 起きること | 扱い |
| --- | --- | --- |
| AI の作業環境（Linux の aarch64、`gitleaks` 無し） | `core.hooksPath` を設定した clone 先では、`.githooks` を持つブランチの worktree で、AI の commit がすべて止まる。`install-gitleaks.sh` は aarch64 では使えない | 止まったときの出力が、Linux の arm64 の入れ方を案内する。誰がいつ入れるかは「人へ残す判断」に置く |
| 実装の作業場所 | 実装の作業場所で `npm ci` を打つと、clone 先と共有の `.git/config` に設定が入る。`.githooks` を足したコミットの後は、実装の作業場所での commit にも手元の検査が効く | 実装の計画で、gitleaks 8.30.1 を作業場所の外に置いて `PATH` に足すことを、結合のテストの準備と合わせて扱う。今の漏れの検査の結合のテストにも gitleaks が要る |
| `.githooks` を持たないブランチ | 設定済みの clone 先でも、`.githooks` の無いブランチの worktree では、フックが動かずに commit が通る | 手元の検査は最後の関門ではなく、Pull Request の検査が止める |
| `git commit` 以外で作るコミット | 衝突の無い `git merge`（pre-commit ではなく pre-merge-commit フックを起動する）、`git rebase`・`git cherry-pick`・`git am` は pre-commit を起動しない | 対象にしない（要求の前提 4）。Pull Request の検査が止める |
| エディタの git の画面（VS Code など） | フックはエディタの `PATH` で動くので、端末で入れた gitleaks が見えず止まることがある | 止まったときの出力が、足りないツールを示す |
| `package.json` の `scripts` | 同じ時期に `scripts` を直す別の変更と、行が衝突することがある | 衝突は行の追加だけなので、マージのときに両方を残す |

## テスト設計

| 受け入れ条件 | どの振る舞いで縛るか | どう壊したら落ちるべきか |
| --- | --- | --- |
| 1 | 許可に無い 12 桁の数字を含むファイルをステージして commit すると、commit は作られず、終了コードが 0 でなく、出力に規則の名前 `nd-aws-account-id` とファイルの名前が出る。出力に当たった値と行の残りが無い | 当たりがあっても 0 を返すと落ちる。`--paths` を外して `file-<番号>` が出ると落ちる。当たった行を出すと落ちる |
| 2 | 当たりの無いファイルをステージして commit すると、commit が作られ、終了コードが 0 | 対象があれば必ず止めるように壊すと落ちる |
| 3 | フックの設定のスクリプトを打った一時のリポジトリの根と、その後に作った worktree の両方で、1 と 2 が成り立つ。`npm ci` そのものは、マージの前の手動の確認で clone 先の根と新しい worktree で見る | `core.hooksPath` を git で追跡しない生成物のディレクトリに向けると落ちる。worktree で設定が効かないように壊すと落ちる |
| 4 | 実装の Pull Request の差分（`git diff --name-only <ベース>...HEAD`）に、一覧の 8 件が出ない | 8 件のどれかを直すと、マージの前の確認で落ちる |
| 5 | `PATH` から gitleaks を外したとき、gitleaks の隣の `gitleaks.default.toml` を外したとき、`tomllib` を読み込めない `python3` にしたときのそれぞれで、commit が止まり、足りないツールの名前と入れ方が出る | ツールの調べを外して案内が出なくなると落ちる。ツールが足りないときに 0 を返すと落ちる |
| 6 | `leak-scan.sh` が当たり無しで 1 か 2 で終わったとき（`.gitleaksignore` をステージしたときなど）に、commit が止まる | `leak-scan.sh` の終了コードを見ずに当たりの行の有無で決めると落ちる |
| 7 | ステージしていない変更・未追跡のファイル・変更していない既存のファイルに当たりがあっても止まらない。作業ツリーでは値を消し、ステージした内容に値が残っていれば止まる | 作業ツリーのファイルを探すように壊すと落ちる。リポジトリ全体を書き出すように壊すと落ちる |
| 8 | ステージした変更が削除だけのとき、ツールが足りない手元でも commit が止まらない | 対象が空でもツールを調べて止めるように壊すと落ちる |
| 9 | `.gitleaks.toml` の規則だけに当たる値と、`tools/checks/gitleaks-default.toml` の規則だけに当たる値で、それぞれ止まる。環境の `LEAK_CHECK_PATTERN` に、ステージした値に当たる正規表現を置いても、結果が変わらない | 片方の規則での探しを外すと落ちる。`LEAK_CHECK_PATTERN` を探しに使うと落ちる |
| 10 | git の作業ツリーでない場所と、`PATH` に git が無い場所で、フックの設定のスクリプトが 0 で終わる。想定外の失敗でも 0 で終わる。git の無い場所での `npm ci` は、マージの前の手動の確認で見る。GitHub Actions の `npm ci` は、実装の Pull Request の CI で見る | 失敗をそのまま投げて 0 以外で終わると落ちる |
| 11 | `core.hooksPath` が別の値のときと、フックのディレクトリに `.sample` で終わらないファイルがあるときに、設定を書かず、手元の検査が動かないことを出す。別の値のときの案内には、`leakcheck.chainedHooksPath` に今の値を控える手順が出る。どちらの案内にも、前からのフックを元の場所に置いたままにすることが出る | 条件を見ずに書くと落ちる。案内を出さないと落ちる。案内が前からのフックを `.githooks` へ移す手順に戻ると落ちる |
| 11（前からの pre-commit とのつなぎ） | 一時のリポジトリで、案内の手順を打った後に次が成り立つ。(1) フックのディレクトリの `pre-commit` が 1 で終わると、当たりが無くても commit が止まる。(2) その `pre-commit` が 0 で終わっても、当たりがあれば止まる。(3) どちらも通れば commit が作られ、`pre-commit` が動いた印のファイルが残る。(4) `leakcheck.chainedHooksPath` に置いたディレクトリの `pre-commit` でも (1)〜(3) が成り立つ。(5) 前からの `pre-commit` が当たりのあるファイルをステージすると止まる。(6) `leakcheck.chainedHooksPath` が `.githooks` を指しても、起点が自分を呼び続けずに終わる。(7) `core.hooksPath` が `~/` で始まる値（ホームのディレクトリを一時のディレクトリに差し替えて作る）でも、案内どおりにその値を `leakcheck.chainedHooksPath` に控えると、そのディレクトリの `pre-commit` が動いた印のファイルが残り、`pre-commit` が 1 で終わると止まる | つなぐ先の終了コードを捨てると (1) で落ちる。つなぐ先が 0 なら手元の検査を飛ばすと (2) で落ちる。手元の検査を先に起動すると (5) で落ちる。自分を指すときの扱いを外すと (6) で終わらずに落ちる。設定を `--path` を付けずに読むと (7) で落ちる |
| 12 | 今の漏れの検査の結合のテストが、変えずに通る。8 件が変わらないので、同じ入力で同じ当たりと終了コードになる（4 と同じ確認） | 8 件のどれかを直すと、4 の確認で落ちる |

詳細設計は [design-detail.md](./design-detail.md) にある（新設する関数が 19 個、シグネチャを変える既存の関数が 0 個なので、別ファイルにした）。

## 設計の結果

| 課題 | 扱い | 統合先 | 触るファイル |
| --- | --- | --- | --- |
| #474 | 実装する | — | `.githooks/pre-commit`（新設）、`tools/checks/staged-leak-scan.sh`（新設）、`tools/checks/src/hooks-path.ts`（新設）、`package.json`、`tools/test/hooks-path.test.ts`（新設）、`tools/test/leak-scan-staged.integration.test.ts`（新設）、`docs/specifications/leak-check.md`、`docs/operations/ci-checks.md` |

## 人へ残す判断

| 判断 | 当たるレッドライン | なぜ当たるか |
| --- | --- | --- |
| `npm ci` で、clone 先の git の設定 `core.hooksPath` を書き換えるか | C6 | 利用者の手元の git の設定を変え、commit の振る舞いを変える。書いたことは `npm ci` の出力に出す |
| AI の作業環境（コンテナ）に gitleaks 8.30.1 と隣の `gitleaks.default.toml` を、誰がいつ入れるか | C6 | 利用者の手元の環境に実行ファイルを足す。入れるまで、設定済みの clone 先では AI の commit が止まる |

## 未確認のまま残ること

| 項目 | 内容 |
| --- | --- |
| macOS での動き | macOS（Apple Silicon）の bash 3.2 と BSD のコマンドで本体が動くか、案内どおりに gitleaks と `python3` を入れて手元の検査が通るかは、この作業環境に macOS が無いので分からない。macOS の手元で初めて commit したときに分かる |
| 1 回の commit に掛かる時間 | gitleaks を 2 回起動する時間が、ステージしたファイルの数でどう伸びるかは分からない。実装の結合のテストと、マージの前の手動の確認で測る |

## 外部の調査

| 種類 | 調べるか | 理由 |
| --- | --- | --- |
| 標準・仕様 | 調べる | git のフックと `core.hooksPath` の解決のされ方、npm の `prepare` が動く時点が、worktree と `npm ci` の受け入れ条件を決める |
| 主要な製品 | 調べる | gitleaks 自身の pre-commit と、GitHub の push protection が、同じ問題をどの時点でどう止めているかを比べる |
| ライブラリとサービス | 調べる | フックを管理するライブラリ（husky など）を使うか、自前で書くかを決める。gitleaks の配布物が手元の OS を覆うかを見る |

### 標準・仕様

| # | 標準・仕様 | 何を定めているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| STD1 | git-config の `core.hooksPath` | フックを探すディレクトリ。相対パスは、フックを起動するディレクトリ（作業ツリーの根）からの相対になる | 相対パス `.githooks` を書き、worktree ごとにその作業ツリーの `.githooks` を使う（決定 2） | https://git-scm.com/docs/git-config （2026-12-11） |
| STD2 | githooks の `pre-commit` | `git commit` が commit を作る前に起動し、0 以外で終わると commit を中止する。`--no-verify` で飛ばせる。作業ツリーの根で起動し、`GIT_DIR`・`GIT_INDEX_FILE` などを渡す | 終了コードで止める（決定 1）。`leak-scan.sh` を起動する前に git の環境変数を外す（処理の流れ） | https://git-scm.com/docs/githooks （2026-12-11） |
| STD3 | npm の lifecycle scripts | `npm ci` は `prepare` を起動する。引数なしの `npm install` も起動する | `prepare` でフックの設定のスクリプトを起動する（決定 2） | https://raw.githubusercontent.com/npm/cli/latest/docs/lib/content/using-npm/scripts.md （2026-12-11） |

### 主要な製品

| # | 製品 | どう解いているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| PRD1 | gitleaks の pre-commit | pre-commit のフレームワークのフックとして `gitleaks git --pre-commit --redact --staged --verbose` を起動し、ステージした差分を探す | 当たり方が `leak-scan.sh` とずれ、`--verbose` で行の残りを出すので使わない（決定 3） | https://raw.githubusercontent.com/gitleaks/gitleaks/v8.30.1/.pre-commit-hooks.yaml 、 https://raw.githubusercontent.com/gitleaks/gitleaks/v8.30.1/README.md （2026-12-11） |
| PRD2 | GitHub の push protection | push の時点で、秘密の形と、利用者が定めた独自の正規表現に当たる push をサーバーが止める | commit が手元の履歴に入った後で止まり、規則が二重になるので使わない（決定 1） | https://docs.github.com/en/code-security/secret-scanning/introduction/about-push-protection （2026-12-11） |

### ライブラリとサービス

| # | 候補 | バージョン | ライセンス | 最後のリリースの日付 | 終了のアナウンス | 要件を満たすか | 出典 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| LIB1 | husky | 9.1.7 | MIT | 2024-11-18 | 無し | 満たさない。`core.hooksPath` を既存の値を見ずに `.husky/_` に書き、その実体を git で追跡しない生成物に置く（受け入れ条件 3・11） | `npm view husky`、 https://unpkg.com/husky@9.1.7/index.js （2026-12-11） |
| LIB2 | simple-git-hooks | 2.14.0 | MIT | 2026-08-28 | 無し | 満たさない。フックのディレクトリの `pre-commit` を上書きする | `npm view simple-git-hooks`、 https://unpkg.com/simple-git-hooks@2.14.0/simple-git-hooks.js （2026-12-11） |
| LIB3 | lefthook | 2.3.2 | MIT | 2026-12-07 | 無し | 使わない。1 つのフックのために OS ごとの実行ファイルの依存が増える | `npm view lefthook`、 https://raw.githubusercontent.com/evilmartians/lefthook/master/README.md （2026-12-11） |
| LIB4 | pre-commit | 4.7.0 | MIT | 2026-10-12 | 無し | 満たさない。手元ごとに入れる必要があり、`npm ci` だけでは動かない。`core.hooksPath` が設定済みだと入れるのを拒む | https://pypi.org/pypi/pre-commit/json 、 https://raw.githubusercontent.com/pre-commit/pre-commit/main/pre_commit/commands/install_uninstall.py （2026-12-11） |
| LIB5 | gitleaks（今の依存） | 8.30.1 | MIT | 2026-03-21 | 無し | 満たす。同じリリースに `darwin_arm64`・`darwin_x64`・`linux_arm64`・`linux_x64` のアセットと `gitleaks_8.30.1_checksums.txt` がある | `gh api repos/gitleaks/gitleaks/releases/tags/v8.30.1`、 https://raw.githubusercontent.com/gitleaks/gitleaks/v8.30.1/LICENSE （2026-12-11） |

### 確かめられなかったこと

| 対象 | 試した手段 | 結果と理由 |
| --- | --- | --- |
| lefthook が既存の `core.hooksPath` をどう扱うか | https://raw.githubusercontent.com/evilmartians/lefthook/master/docs/mdbook/usage/commands/install.md の取得と、README の `hooksPath` の検索 | 文書の取得は失敗し、README に `hooksPath` の記述は無かった。採らない理由は依存の増加で足りるので、これ以上調べていない |

調べた量: 候補 10 件・取得の試み 25 回。
