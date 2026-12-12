# 漏れの検査: 当たりを commit の時点の手元で止める仕組みの詳細設計（#474）

元の設計書は [design.md](./design.md) である。この文書は、設計書の構成要素をファイルと関数の粒度へ下ろす。設計書の決定で説明が済むことは決定の番号で指し、この文書で新たに決めたことには理由を添える。

## モジュールマップ

新設するのは 3 つの実行ファイル（フックの起点・手元の検査の本体・フックの設定のスクリプト）と 2 つのテストである。`*` は新設を示す。

```text
.githooks/
  pre-commit *                              フックの起点（bash。実行できる属性 100755 で追跡する）
package.json                                prepare を足す
tools/
  checks/
    staged-leak-scan.sh *                   手元の検査の本体（bash。100755 で追跡する）
    src/
      hooks-path.ts *                       フックの設定のスクリプト（Node。依存を足さない）
  test/
    hooks-path.test.ts *                    フックの設定のスクリプトの単体テスト（子プロセスを起こさない）
    leak-scan-staged.integration.test.ts *  手元の検査の結合のテスト（git と gitleaks を起こす）
docs/
  specifications/leak-check.md              手元の検査の構成要素と振る舞いを足す
  operations/ci-checks.md                   手元の検査に要る道具と、止まったときの扱いを足す
```

依存の向き: 実行の依存は次の 2 本である。前から使っていた pre-commit を、この文書では「つなぐ先」と呼ぶ（設計書の「前から使っていた pre-commit とのつなぎ」）。

- `package.json` の `prepare` → `hooks-path.ts` → git
- git → `.githooks/pre-commit`（フックの起点）。起点は、つなぐ先があればそれを先に起動し、次に `staged-leak-scan.sh` → `leak-scan.sh` → `leak_scan/` → gitleaks の順に検査を起動する。つなぐ先は `leak-scan.sh` を呼ばない

2 本は互いを呼ばない。2 本をつなぐのは、`hooks-path.ts` が git の設定に書く値 `.githooks` と、リポジトリのディレクトリ `.githooks` だけである。`staged-leak-scan.sh` は `install-gitleaks.sh` を起動せず、`GITLEAKS_VERSION=` の行を文字として読む。循環は無い。

分け方の理由: フックの起点と本体を分けるのは、つなぐ先の扱い（決定 8）と検査（決定 3〜6）を別々に試せるようにするためである。起点の名前は、git の決まりで `.githooks/pre-commit` に固定される。本体は `leak-scan.sh` の隣に置き、検査の部品を `tools/checks/` に集める。フックの設定を bash でなく Node で書くのは決定 2 による。`prepare` はどの OS でも Node で動き、git が無い場所でも起動の時点で失敗しない。

| パス | 種類 | 役割 1 文 | 依存する先 | クラスまたはモジュール | メソッドと最上位の関数 |
| --- | --- | --- | --- | --- | --- |
| `.githooks/pre-commit` | 新設 | つなぐ先の pre-commit と手元の検査の本体を順に起動し、両方の結果で commit を止める | git、`tools/checks/staged-leak-scan.sh` | シェルのスクリプト | `chain_target`・`is_self`・`main`（新設） |
| `tools/checks/staged-leak-scan.sh` | 新設 | ステージした内容を書き出し、2 つの規則で `leak-scan.sh dir` に探させ、終了コードを決める | git、`leak-scan.sh`、`install-gitleaks.sh`（文字として読む）、`python3`、gitleaks | シェルのスクリプト | `list_targets`・`check_tools`・`gitleaks_hint`・`python_hint`・`pinned_version`・`warn_version`・`export_targets`・`export_rule`・`run_scans`・`cleanup`・`main`（新設） |
| `tools/checks/src/hooks-path.ts` | 新設 | `core.hooksPath` を条件に合うときだけ `.githooks` にし、ほかは案内を出して 0 で終える | `node:child_process`・`node:fs`・`node:path`・`node:url` | モジュール | `runGit`・`readHooksState`・`decideHooksAction`・`applyHooksAction`・`mainHooksPath`（新設） |
| `package.json` | 変更 | `scripts.prepare` に `node tools/checks/src/hooks-path.ts` を足す | `tools/checks/src/hooks-path.ts` | — | — |
| `tools/test/hooks-path.test.ts` | 新設 | 判定と出力を、偽の git の実行と一時のディレクトリで確かめる | `tools/checks/src/hooks-path.ts`、`tools/test/support/temp-tree.ts` | テスト | — |
| `tools/test/leak-scan-staged.integration.test.ts` | 新設 | 一時のリポジトリで実際に `git commit` を打ち、受け入れ条件 1〜3・5〜11 を確かめる | git、gitleaks、`tools/test/support/leak-scan.ts`、`tools/test/support/temp-tree.ts`、`tools/test/support/require-binary.ts` | テスト | — |
| `docs/specifications/leak-check.md` | 変更 | 「構成要素と責務」の表に 3 つの要素を足し、「仕様」に手元の検査の節を足す | — | — | — |
| `docs/operations/ci-checks.md` | 変更 | 「手元の検査に要る道具」に gitleaks の行と、commit が止まったときの読み方を足す | — | — | — |

型どうしの関係が単純なので、設計書にも「構造」の図を置いていない。`hooks-path.ts` の内部の型は、下の「フックの設定のスクリプト」の「内部のデータと定数」に書く。

## フックの起点

満たす決定: 決定 1・決定 8、受け入れ条件 1・2・3・11

分け方の理由: つなぐ先の場所を決める処理（`chain_target`）と、自分自身かを見分ける処理（`is_self`）を分ける。つなぐ先の場所は設定の有無で 2 通りあり、自分自身の判定は物理パスの比較だけなので、別々に試せる。起点は検査の中身を持たない（決定 8）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `chain_target` | `.githooks/pre-commit` | 新設 | `chain_target` → 標準出力につなぐ先の `pre-commit` のパス（無ければ空）、終了コード 0 | git の設定 `leakcheck.chainedHooksPath` か共有の git ディレクトリのフックのディレクトリから、つなぐ先のパスを決める |
| `is_self` | `.githooks/pre-commit` | 新設 | `is_self <パス>` → 終了コード 0（自分自身）か 1（別のファイル） | 渡したパスが、今動いている起点と同じファイルかを、ディレクトリの物理パスとファイルの名前で比べる |
| `main` | `.githooks/pre-commit` | 新設 | `main "$@"` → 終了コード 0 か 1 | つなぐ先を起動し、続けて本体を起動し、2 つの終了コードから起点の終了コードを決める |

- `chain_target`
  - 事前条件: 今のディレクトリが作業ツリーの根である（githooks の決まり）
  - 事後条件: `leakcheck.chainedHooksPath` があれば `<その値>/pre-commit` を出す。無ければ `$(git rev-parse --git-common-dir)/hooks/pre-commit` を出す。どちらも、実行できるファイルでなければ空を出す
  - 設定の読み方: `git config --path --get leakcheck.chainedHooksPath` で読む。`--path` を付けると、git が `core.hooksPath` と同じく `~/` をホームのディレクトリへ展開した値を返す（[git-config の pathname 型](https://git-scm.com/docs/git-config)）。`--path` を付けない `--get` は `~/custom-hooks` をそのまま返す。この値を作業ツリーの根からの相対パスとして解決すると、前からの pre-commit が見つからず、出力無しで飛ばされる。展開した後も相対の値は、作業ツリーの根から解決する
  - 副作用: `git config --path --get` と `git rev-parse` を起動する
- `main`
  - 事前条件: git が起動した（環境変数 `GIT_INDEX_FILE` などが渡っている）
  - 事後条件: 終了コードは、つなぐ先と本体がどちらも 0 なら 0、どちらかが 0 以外なら 1 である
  - 副作用: つなぐ先と本体を子プロセスで起動する。起動の間だけ環境変数 `LEAKCHECK_IN_CHAIN=1` を置いてつなぐ先へ渡す

本体の場所は、起点のファイルの場所から `<起点のディレクトリ>/../tools/checks/staged-leak-scan.sh` で決める。今のディレクトリに頼らないのは、git 以外から起点を直に起動したときも、同じ作業ツリーの本体を起動するためである。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `chain_target` | `leakcheck.chainedHooksPath` のディレクトリが無い | 利用者が設定した後にディレクトリを消した | 実行できるファイルかの判定 | 既定値で続ける（つなぐ先を空にする） | 出力無し。本体だけが動く | 後始末無し。直せば次の commit から効く |
| `chain_target` | `git rev-parse --git-common-dir` が失敗する | git の作業ツリーでない場所から起点を直に起動した | `git rev-parse` の終了コード | 既定値で続ける（つなぐ先を空にする） | 出力無し。本体が同じ理由で止まる | 後始末無し |
| `main` | つなぐ先が 0 以外で終わる | 前からの pre-commit の検査が落ちた | つなぐ先の終了コード | 本体を起動してから止める | つなぐ先と本体の出力をそのまま出す。終了コード 1 | 後始末無し。直してから commit し直せる |
| `main` | 本体が無いか実行できない | `.githooks` があり本体の無い古いコミットを取り出した、または属性 100755 が落ちた | 本体の実行できるファイルかの判定 | 止める | `pre-commit: 手元の検査の本体が無い: <パス>` を標準エラーへ出す。終了コード 1 | 後始末無し。正しいブランチを取り出すか `--no-verify` で飛ばす |
| `main` | 自分自身を呼び続ける | `leakcheck.chainedHooksPath` が `.githooks` か、起点へのシンボリックリンクを指す | `is_self` と `LEAKCHECK_IN_CHAIN` | 既定値で続ける（つなぐ先を起動しない） | 出力無し | 後始末無し |

`LEAKCHECK_IN_CHAIN` はこの文書で決めた扱いである。`is_self` はディレクトリの物理パスを比べるので、つなぐ先が起点へのシンボリックリンクのときは別のファイルと判定する。macOS の標準の bash 3.2 の環境には、`readlink -f` を使えないバージョンがある。そのため、リンクを辿り切る処理は書かない。代わりに、起点はつなぐ先を起動する間 `LEAKCHECK_IN_CHAIN=1` を置き、この値を受けた起点は何もせずに 0 で終える。検査は外側の起点が続けて起動するので、検査は飛ばされない。

### 単体テストの観点

起点は bash で、単体テストの枠を持たない。下の観点は結合のテスト（`leak-scan-staged.integration.test.ts`）で確かめる。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `chain_target` | 設定が無いとき、共有の git ディレクトリの `hooks/pre-commit` を起動する。設定があるとき、そのディレクトリの `pre-commit` を起動する | 相対パスの設定を、worktree でもその作業ツリーの根から解決する。`~/` で始まる設定を、ホームのディレクトリの下として解決する | 設定のディレクトリが無いときは本体だけが動いて通る |
| `is_self` | 設定が `.githooks` を指すとき、つなぐ先を起動せずに終わる | 設定が起点へのシンボリックリンクを指すときも終わる（`LEAKCHECK_IN_CHAIN` で止まる） | — |
| `main` | どちらも 0 なら commit が作られ、つなぐ先が動いた印のファイルが残る | つなぐ先が当たりのファイルをステージすると止まる（本体が後に動く） | つなぐ先が 1 なら止まる。つなぐ先が 0 でも当たりがあれば止まる。本体が無ければ止まる |

## 手元の検査の本体

満たす決定: 決定 3・決定 4・決定 5・決定 6、受け入れ条件 1・2・5・6・7・8・9

分け方の理由: 設計書の「処理の流れ」の 5 つのステップ（対象の一覧・ツールの調べ・書き出し・規則のファイル・探し）を、それぞれ 1 つの関数にする。入れ方の案内は OS と CPU で分かれる表なので、ツールの調べから `gitleaks_hint` と `python_hint` に分ける。固定のバージョンは `install-gitleaks.sh` だけが持つので（決定 6、Value 13）、読み出しを `pinned_version` に閉じる。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `list_targets` | `tools/checks/staged-leak-scan.sh` | 新設 | `list_targets` → 大域の配列 `T_MODE`・`T_SHA`・`T_PATH` を埋める。終了コード 0 か 1 | ステージした変更のうち、削除とサブモジュールを除く追加・変更・型の変更を、index の mode と blob とパスの組で並べる |
| `check_tools` | 同上 | 新設 | `check_tools` → 終了コード 0（そろっている）か 1（足りない） | gitleaks・隣の `gitleaks.default.toml`・`tomllib` を読み込める `python3` を調べ、足りないものをすべて入れ方とともに出す |
| `gitleaks_hint` | 同上 | 新設 | `gitleaks_hint <uname -s> <uname -m> <バージョン>` → 標準エラーに案内の行 | 設計書の「ツールが足りないとき」の表の gitleaks の 3 行から、手元に合う 1 行を出す |
| `python_hint` | 同上 | 新設 | `python_hint <uname -s>` → 標準エラーに案内の行 | 同じ表の `python3` の 2 行から、手元に合う 1 行を出す |
| `pinned_version` | 同上 | 新設 | `pinned_version` → 標準出力にバージョン（読めなければ空） | `install-gitleaks.sh` の `GITLEAKS_VERSION=` の行から固定のバージョンを読む |
| `warn_version` | 同上 | 新設 | `warn_version <固定のバージョン>` → 終了コード 0 | `gitleaks version` の値が固定のバージョンと違えば、警告の 1 行を出す |
| `export_targets` | 同上 | 新設 | `export_targets <木>` → 終了コード 0 か 1 | 対象を index の blob の中身のまま木へ書き出す。シンボリックリンクはリンクとして作る |
| `export_rule` | 同上 | 新設 | `export_rule <規則のパス> <木> <木の外>` → 標準出力に `leak-scan.sh` へ渡すパス。終了コード 0 か 1 | 規則のファイルが対象なら木の中の相対パスを、対象でなければ index から木の外へ書き出した絶対パスを返す |
| `run_scans` | 同上 | 新設 | `run_scans <木> <規則のパス>...` → 終了コード 0（すべて 0）か 1 | 木を今のディレクトリにし、git の環境変数と `LEAK_CHECK_PATTERN` を外した部分シェルで、規則ごとに `leak-scan.sh dir <規則> --paths` を起動する |
| `cleanup` | 同上 | 新設 | `cleanup` → 終了コード 0 | 一時ディレクトリを消す。`trap` の `EXIT`・`INT`・`TERM` から呼ぶ |
| `main` | 同上 | 新設 | `main` → 終了コード 0 か 1 | 上の関数を設計書の「処理の流れ」の順に呼び、止めるときは理由と次にすることの行を出す |

- `list_targets`
  - 事前条件: git が渡した `GIT_INDEX_FILE` が残っている（外すのは `run_scans` の部分シェルの中だけ）
  - 事後条件: 3 つの配列の同じ添字が 1 つのファイルを表す。`git diff --cached --raw -z --no-renames --diff-filter=AMT` の結果のうち、mode が `160000`（サブモジュール）の行は含まない。名前の変更は `--no-renames` で削除と追加に分かれ、追加の側だけが入る
  - 副作用: `git diff` を起動する
- `check_tools`
  - 事後条件: 足りないものが 1 つでもあれば、足りないものの名前と入れ方をすべて出し終えてから 1 を返す（設計書の「ツールが足りないとき」）
  - 副作用: `command -v gitleaks`・`python3 -c 'import tomllib'` を起動する
- `export_targets`
  - 事前条件: `<木>` は `cleanup` が消す一時ディレクトリの下の、空のディレクトリである
  - 事後条件: 対象ごとに `<木>/<パス>` があり、中身は `git cat-file blob <sha>` の出力と同じバイト列である（smudge のフィルタと改行の変換を通さない。決定 3）。mode が `120000` のものは、blob の中身を指す先としたシンボリックリンクである
  - 副作用: `git cat-file` を起動し、ファイルとディレクトリを作る
- `export_rule`
  - 事後条件: 規則のパスが `T_PATH` にあれば、木の中の相対パスを出す（決定 4）。`leak-scan.sh` は、木の中の相対パスで渡された設定のファイルを、探す対象から外す（`leak_scan/tree.py` の `is_excluded`）。そのため、規則のファイル自身は探されない。規則のパスが `T_PATH` に無ければ、`git cat-file blob :<規則のパス>` を `<木の外>/<規則のファイルの名前>` へ書き、その絶対パスを出す
  - 副作用: `git cat-file` を起動し、ファイルを作る
- `run_scans`
  - 事後条件: 1 つ目の規則が 0 以外でも 2 つ目を起動する。`leak-scan.sh` の標準出力と標準エラーは加工せずに標準エラーへ出す（決定 5）。加工しなくても値は出ない。`--paths` を渡しても、`leak-scan.sh` は gitleaks を `--redact=100` を付けて `--verbose` を付けずに起動する。そのため、出るのはファイルの名前・行の番号・gitleaks の記録の行だけである。どれかが 0 以外なら、その規則の名前と終了コードを記録して 1 を返す
  - 副作用: 部分シェルの中で `git rev-parse --local-env-vars` の一覧と `LEAK_CHECK_PATTERN` を `unset` し、`leak-scan.sh` を起動する。外すのを部分シェルに閉じるので、起点の環境は変わらない

`leak-scan.sh` と `install-gitleaks.sh` の場所は、本体のファイルの場所（`cd "$(dirname "$0")" && pwd -P`）から決める。作業ツリーの根を `git rev-parse --show-toplevel` で引くと、git が渡した `GIT_DIR` によって別の作業ツリーを指すことがあるためである。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `list_targets` | `git diff --cached` が失敗する | index が壊れている、git の作業ツリーでない | `git diff` の終了コード | 止める | `staged-leak-scan: ステージした変更を読めない` を出す。終了コード 1 | 一時ディレクトリはまだ作っていない。git の状態を直して commit し直す |
| `check_tools` | gitleaks か隣の `gitleaks.default.toml` が無い | 手元に入れていない | `command -v` とファイルの有無 | 止める | 足りないものの名前と `gitleaks_hint` の行を出す。終了コード 1 | 後始末無し。入れてから commit し直す |
| `check_tools` | `tomllib` を読み込める `python3` が無い | `python3` が無いか 3.11 より古い | `python3 -c 'import tomllib'` の終了コード | 止める | 足りないものの名前と `python_hint` の行を出す。終了コード 1 | 同上 |
| `pinned_version` | 定数の行を読めない | `install-gitleaks.sh` が無い、行の形が変わった | `sed` の結果が空 | 既定値で続ける。バージョンを比べない。案内の中のバージョンの所には「`install-gitleaks.sh` の `GITLEAKS_VERSION` を見る」と出す | 出力は案内の中だけ | 後始末無し |
| `warn_version` | バージョンが違う | Homebrew などで別のバージョンを入れた | `gitleaks version` の値の比較 | 既定値で続ける（決定 6） | `staged-leak-scan: gitleaks <手元> は固定のバージョン <固定> と違う。当たり方が Pull Request の検査とずれることがある` を出す。終了コード 0 | 後始末無し |
| `export_targets` | 書き出せない | 一時ディレクトリの置き先の空きが無い、パスに書けない文字がある | `git cat-file` と書き込みの終了コード | 止める | `staged-leak-scan: ステージした内容を書き出せない` を出す。終了コード 1 | `cleanup` が一時ディレクトリを消す。直してから commit し直す |
| `export_rule` | 規則のファイルを index から読めない | ステージした変更で規則のファイルを消した | `git cat-file` の終了コード | 止める | `staged-leak-scan: 規則のファイルを index から読めない: <規則のパス>` を出す。終了コード 1 | `cleanup` が消す。規則のファイルを戻して commit し直す |
| `run_scans` | `leak-scan.sh` が 1 で終わる | 当たりがある、または探し終えられない | 終了コード | 2 つ目も起動してから止める | `leak-scan.sh` の行をそのまま出し、最後に `staged-leak-scan: <規則のパス> の探しが終了コード 1 で終わったので commit を止めた。上の行の当たりを直してステージし直す。正当な当たりは docs/operations/ci-checks.md の「正当な当たりを規則単位で外す」に従う` を出す。終了コード 1 | `cleanup` が消す。直してから commit し直す |
| `run_scans` | `leak-scan.sh` が 2 で終わる | `.gitleaksignore` をステージした、規則のファイルが無い | 終了コード | 2 つ目も起動してから止める（受け入れ条件 6） | `leak-scan.sh` の行と、終了コード 2 を示す最後の行を出す。終了コード 1 | 同上 |
| `main` | 割り込まれる | 利用者が Ctrl-C を押した | `trap` の `INT`・`TERM` | 止める | 終了コード 1 | `cleanup` が消す。commit し直せる |

`pinned_version` が読めないときに止めず続けるのは、この文書で決めた扱いである。固定のバージョンは警告と案内にだけ使い、探しの結果を左右しない。読めないことを理由に commit を止めると、`install-gitleaks.sh` の書き方を変えただけで、すべての手元の commit が止まる。

### 分岐の条件と結果

`main` は、設計書の「処理の流れ」の図のとおりに進む。分岐が多いのは、入れ方の案内を選ぶ `gitleaks_hint` である。

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `gitleaks_hint` | `uname -s` が `Linux` で、`uname -m` が `x86_64` か `amd64` | `tools/checks/install-gitleaks.sh <置く先>` を打ち、置く先を `PATH` に足す |
| `gitleaks_hint` | `uname -s` が `Darwin` で、`uname -m` が `arm64` か `x86_64` | リリース v`<バージョン>` の `gitleaks_<バージョン>_darwin_<arm64 か x64>.tar.gz` とチェックサムのファイルを取り、チェックサムを照合して取り出し、同じタグの `config/gitleaks.toml` を `gitleaks.default.toml` の名前で隣に置く |
| `gitleaks_hint` | `uname -s` が `Linux` で、`uname -m` が `aarch64` か `arm64` | 上と同じ手順で `linux_arm64` のアセットを使う |
| `gitleaks_hint` | 上のどれでもない | 手元の検査がこの OS と CPU に対応していないことと、WSL2 か Linux か macOS で commit することを出す |
| `python_hint` | `uname -s` が `Darwin` | Homebrew か python.org の配布で 3.11 以上を入れる |
| `python_hint` | それ以外 | 配布のパッケージか pyenv で 3.11 以上を入れる |

- 繰り返しの終わる条件: `list_targets` は `git diff -z` の出力を読み終えたら終わる。`export_targets` は `T_PATH` の要素の数だけ回る。`run_scans` は規則の数（2）だけ回る
- 計算量の注意: gitleaks の起動は対象の数によらず 2 回である（決定 5）。`git cat-file` は対象ごとに 1 回起動する。対象が数千のときに遅ければ `git cat-file --batch` へ替えるが、1 回の commit で触るファイルの数を見込んで、まずは 1 回ずつ起動する

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `RULE_FILES` | 定数（配列） | `tools/checks/staged-leak-scan.sh` | `tools/checks/gitleaks-default.toml`・`.gitleaks.toml`（この順） |
| `T_MODE`・`T_SHA`・`T_PATH` | 大域の配列 | 同上 | 空 |
| `GITLEAKS_VERSION` | 定数（読むだけ） | `tools/checks/install-gitleaks.sh` | 8.30.1 |
| 一時ディレクトリ | 設定値 | `mktemp -d "${TMPDIR:-/tmp}/staged-leak-scan.XXXXXX"` | 下に `tree/`（書き出した木）と `rules/`（木の外に置く規則）を作る |

`RULE_FILES` の 2 つのパスは、`.github/workflows/ci.yml` の `leak-check` の手順にも書かれている。YAML とシェルで 1 つの定数を共有する手段は無い。そこで、結合のテストが `ci.yml` を文字として読み、`leak-check` が渡す規則の組と `RULE_FILES` が一致することを確かめる（Value 13）。

bash 3.2 で動かすため、`mapfile` と連想配列を使わない（設計書の「非機能の実現方式」の移行性）。`set -u` の下で空の配列を展開すると bash 3.2 では未定義の変数として止まるので、配列は `${T_PATH[@]+"${T_PATH[@]}"}` の形で展開する。

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 別々の worktree での `git commit` | 一時ディレクトリの置き先（`$TMPDIR`） | `mktemp -d` が名前の重ならないディレクトリを作る。index は worktree ごとに別である | 中断しても `cleanup` が消す。消し損ねたディレクトリは次の起動に影響しない |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `run_scans` | `leak-scan.sh --paths` の行（規則の名前・ファイルの名前・行の番号・gitleaks の記録の行） | 標準エラー | 当たった値と行の残り（`leak-scan.sh` が出さない。決定 5） |
| `check_tools`・`gitleaks_hint`・`python_hint` | 足りないものの名前と入れ方 | 標準エラー | 無し |
| `main`・`warn_version` | `staged-leak-scan:` で始まる、止めた理由と次にすること、バージョンの警告 | 標準エラー | ステージした内容、`LEAK_CHECK_PATTERN` の値 |

通すときは、バージョンの警告のほかに何も出さない（設計書の入出力のコントラクト）。

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `export_targets` | `tools/checks/export-tree.sh` | ファイルを読んだ（使い方の行） | 使えない。取り出すのはコミットの木か範囲の履歴で、index を読む使い方が無い。「秘密を受けて動くコードと設定の一覧」の 8 件の 1 つなので、引数を足せない（受け入れ条件 4） |
| `run_scans` | `tools/checks/leak-scan.sh` | ファイルを読んだ | 使う。`dir` と `--paths` をそのまま渡す（決定 3・5） |
| `run_scans` | `tools/checks/leak-scan-secret.sh` | 仕様の「構成要素と責務」を読んだ | 使えない。秘密の正規表現を重ねる処理を持ち、手元の検査は秘密を受け取らない（受け入れ条件 9） |
| `pinned_version` | `tools/checks/install-gitleaks.sh` の `GITLEAKS_VERSION` | `rg -n "GITLEAKS_VERSION" tools .github` | 使う。定数の行を文字として読む |
| `list_targets`・`check_tools`・`gitleaks_hint`・`python_hint`・`warn_version`・`export_rule`・`cleanup`・`main` | `tools/checks/` のシェルのスクリプトの関数 | `rg -n "^[a-z_]+\(\)" tools/checks` | 使えない。ステージした内容と手元のツールを扱う関数は無い |

### 単体テストの観点

本体は bash で、単体テストの枠を持たない。下の観点は結合のテストで確かめる。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `list_targets` | 追加・変更したファイルだけが探される（受け入れ条件 7） | 削除だけのとき、ツールを調べずに通る（受け入れ条件 8）。名前を変えたファイルを探す。サブモジュールは書き出さない | — |
| `check_tools` | そろっていれば先へ進む | 足りないものが 2 つあると、2 つとも出る | gitleaks を外す、隣の設定を外す、`tomllib` を読めない `python3` にする、のそれぞれで止まり、名前と入れ方が出る（受け入れ条件 5） |
| `gitleaks_hint`・`python_hint` | テストを動かす手元の `uname` に合う行が出る | — | — |
| `pinned_version`・`warn_version` | 固定と同じバージョンなら警告が出ない | — | 違うバージョンの偽の gitleaks を `PATH` の先に置くと、警告を出して続ける |
| `export_targets` | 作業ツリーで値を消し、ステージした内容に値が残っていれば止まる（受け入れ条件 7） | シンボリックリンクをステージしても止まらずに探せる | — |
| `export_rule` | `.gitleaks.toml` だけに当たる値と、既定の規則だけに当たる値で、それぞれ止まる（受け入れ条件 9） | ステージした `.gitleaks.toml` に足した規則で止まる（決定 4） | ステージで規則のファイルを消すと止まる |
| `run_scans` | 当たりが無ければ 0 で通る（受け入れ条件 2）。当たりがあれば規則の名前とファイルの名前が出て、値と行の残りが出ない（受け入れ条件 1） | `LEAK_CHECK_PATTERN` に当たる正規表現を置いても結果が変わらない（受け入れ条件 9） | `.gitleaksignore` をステージすると、当たりが無くても止まる（受け入れ条件 6） |
| `main` | — | `RULE_FILES` と `ci.yml` の `leak-check` の規則の組が一致する | 割り込みの後に一時ディレクトリが残らない |

## フックの設定のスクリプト

満たす決定: 決定 2・決定 7・決定 8、受け入れ条件 3・10・11

分け方の理由: git を読む処理（`readHooksState`）、何をするかを決める処理（`decideHooksAction`）、書く処理（`applyHooksAction`）を分ける。決める処理を子プロセスもファイルも触らない関数にし、設計書の「フックの設定のスクリプト」の 5 行の表を単体テストで確かめるためである。git の起動は `runGit` に閉じ、テストでは偽の実行に差し替える。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `runGit` | `tools/checks/src/hooks-path.ts` | 新設 | `runGit(cwd: string, args: readonly string[]): GitResult` | `spawnSync("git", args)` を起動し、git が無いときも投げずに結果を返す |
| `readHooksState` | 同上 | 新設 | `readHooksState(cwd: string, git?: GitRun): HooksState` | git があるか、作業ツリーの中か、`core.hooksPath` の有効な値、フックのディレクトリの `.sample` でないファイルを読む |
| `decideHooksAction` | 同上 | 新設 | `decideHooksAction(state: HooksState): HooksAction` | 状態から、書くかどうかと出す行を決める |
| `applyHooksAction` | 同上 | 新設 | `applyHooksAction(cwd: string, action: HooksAction, git?: GitRun): string[]` | 書くと決めたときだけ `git config --local core.hooksPath .githooks` を打ち、出す行を返す |
| `mainHooksPath` | 同上 | 新設 | `mainHooksPath(cwd: string, git?: GitRun, out?: (line: string) => void): 0` | 3 つの関数を順に呼び、行を出す。想定外の例外も捕まえて 0 を返す |

`mainHooksPath` を呼ぶのは、モジュールが直に起動されたときだけで、`process.cwd()` を渡す。直に起動されたかは、`import.meta.url` と `process.argv[1]` が同じファイルを指すかで見る。終了コードは `process.exitCode = 0` で決め、`process.exit` を呼ばない。

- `readHooksState`
  - 事後条件: 上から順に調べ、当たった種類を返す
    - `git --version` が起動できなければ `no-git`
    - `git rev-parse --is-inside-work-tree` が `true` でなければ `not-work-tree`
    - `git config --get core.hooksPath` に値があれば `configured`（global と system の設定を含む有効な値）
    - 値が無ければ `unset`。`unset` は、`git rev-parse --git-path hooks` のディレクトリの、名前が `.sample` で終わらない項目の名前を昇順で持つ。ディレクトリが無ければ空の一覧にする
  - 副作用: git を最大 4 回起動し、フックのディレクトリを読む
- `applyHooksAction`
  - 事後条件: `action.write` が真で `git config` が 0 で終わったときは、`core.hooksPath` が `.githooks` になっている。書く先は、worktree と共有する `.git/config` である。偽のときは何も書かない
  - 副作用: `git config --local` を起動する

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `runGit` | git が無い | 反映のパイプラインのビルドなど、`PATH` に git が無い | `spawnSync` の `error.code` が `ENOENT` | 呼び出し元へ返す（`status: null`） | 出力無し | 後始末無し |
| `readHooksState` | 作業ツリーでない | 反映のパイプラインのビルドの、git の履歴を持たないソース | `rev-parse` の終了コードと出力 | 呼び出し元へ返す（`not-work-tree`） | `decideHooksAction` が決めた 1 行。終了コード 0 | 後始末無し。clone 先で `npm ci` を打ち直せば設定する |
| `readHooksState` | フックのディレクトリを読めない | 権限が無い | `readdirSync` の例外 | 呼び出し元へ投げる（`mainHooksPath` が捕まえる） | 下の `mainHooksPath` の行 | 同上 |
| `applyHooksAction` | 設定を書けない | `.git/config` に書けない、別の `git config` が同時に設定のロックを持っている | `git config` の終了コード | 既定値で続ける（書かずに終える） | `hooks-path: core.hooksPath を書けなかったので、手元の検査は動かない。git config --local core.hooksPath .githooks を打つ` を出す。終了コード 0 | 後始末無し。`npm ci` を打ち直すか、出した手順を打つ |
| `mainHooksPath` | 想定外の例外 | 上のどれにも当たらない失敗 | `try`・`catch` | 既定値で続ける（受け入れ条件 10） | `hooks-path: 手元の検査を設定できなかった（<例外の message>）` を出す。終了コード 0 | 後始末無し。再実行できる |

設定を書けないときを止めずに 0 で終えるのは、決定 2 と受け入れ条件 10 による。`npm ci` を失敗させると、依存を入れる作業そのものが止まる。

### 分岐の条件と結果

`decideHooksAction` の判定は、設計書の「フックの設定のスクリプト」の 5 行の表のとおりである。ここでは条件を型の値で書き、出す行の中身を決める。設計書の表の 1 行目（git が無い、または作業ツリーの中でない）を `no-git` と `not-work-tree` の 2 行に分けるので、この表は 6 行になる。

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `decideHooksAction` | `no-git` | `write: false`。`hooks-path: git が無いので、手元の検査を設定しなかった` |
| `decideHooksAction` | `not-work-tree` | `write: false`。`hooks-path: git の作業ツリーでないので、手元の検査を設定しなかった` |
| `decideHooksAction` | `configured` で、値が文字列として `.githooks` と等しい | `write: false`。行無し |
| `decideHooksAction` | `configured` で、値がそれ以外 | `write: false`。手元の検査が動かないこと、`git config --local leakcheck.chainedHooksPath <今の値>` と `git config --local core.hooksPath .githooks` の 2 つの手順、今の値のディレクトリの `pre-commit` は起点が先に起動し、ほかのフックは動かなくなること |
| `decideHooksAction` | `unset` で、`.sample` でない項目がある | `write: false`。既存のフックの名前、既存のフックを元の場所に置いたまま `git config --local core.hooksPath .githooks` を打つ手順、既存の `pre-commit` は起点が先に起動し、ほかのフックは動かなくなること |
| `decideHooksAction` | `unset` で、`.sample` でない項目が無い | `write: true`。`hooks-path: core.hooksPath を .githooks にした。commit のたびに漏れの検査が動く` |

`configured` の値を文字列の一致だけで比べ、`./.githooks` や `.githooks` の絶対パスを同じと見ないのは、この文書で決めた扱いである。絶対パスは別の作業ツリーの `.githooks` を指すことがあり、同じとみなすと、後から作った worktree で自分の `.githooks` が動かない（受け入れ条件 3）。別の値として案内を出せば、利用者が相対パスへ直せる。

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `HOOKS_DIR` | 定数 | `tools/checks/src/hooks-path.ts` | `".githooks"` |
| `CHAIN_KEY` | 定数 | 同上 | `"leakcheck.chainedHooksPath"` |
| `GitResult` | 型 | 同上 | `{ status: number \| null; stdout: string }` |
| `GitRun` | 型 | 同上 | `(cwd: string, args: readonly string[]) => GitResult`。既定は `runGit` |
| `HooksState` | 型 | 同上 | `{ kind: "no-git" } \| { kind: "not-work-tree" } \| { kind: "configured"; hooksPath: string } \| { kind: "unset"; existingHooks: string[] }` |
| `HooksAction` | 型 | 同上 | `{ write: boolean; lines: string[] }` |

`CHAIN_KEY` の値 `leakcheck.chainedHooksPath` は、フックの起点（`.githooks/pre-commit`）にも文字列で書く。bash と TypeScript で定数を共有する手段は無い。そこで、結合のテストが、案内の手順どおりに設定した一時のリポジトリでつなぐ先が動くことを確かめ、2 か所の食い違いを落とす。

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 同じ clone の別々の worktree での `npm ci` | 共有の `.git/config` | git の設定のロック（`config.lock`）に任せる。ロックを取れなかった側は「書けなかった」の行を出して 0 で終える | 冪等である。2 回目は `configured` の `.githooks` に当たり、何もしない |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `mainHooksPath` | `hooks-path:` で始まる、設定したこと・設定しなかった理由・使うときの手順 | 標準出力（`npm ci` の記録に残る） | 無し（秘密を扱わない。`core.hooksPath` の今の値は手元のパスで、CI では `unset` に当たり出ない） |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `runGit` | `tools/checks/src/ndf-contract-fetch.ts` の `git` | ファイルを読んだ | 使えない。export されていない非同期の関数で、失敗すると例外を投げる。git が無いときに投げずに返す約束と合わない |
| `runGit` | `tools/test/support/leak-scan.ts` の `gitResult` | ファイルを読んだ | 使えない。テストの支えで、`core.hooksPath=/dev/null` と作り物の作者を付ける |
| `readHooksState`・`decideHooksAction`・`applyHooksAction`・`mainHooksPath` | `tools/` の `hooksPath` を扱う関数 | `rg -n "hooksPath\|githooks" tools docs/specifications docs/operations .github` | 使えない。当たりはテストの支えの `core.hooksPath=/dev/null` だけである |

### 単体テストの観点

`tools/test/hooks-path.test.ts` は、偽の `GitRun` と `useTempTree` の一時のディレクトリで確かめ、子プロセスを起こさない。実際の git での振る舞いは結合のテストが確かめる。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `readHooksState` | 偽の git の答えごとに 4 つの種類を返す | フックのディレクトリが無いとき空の一覧。`pre-commit.sample` だけのとき空の一覧 | — |
| `decideHooksAction` | 上の表の 6 行がそれぞれの結果になる | 値が `./.githooks` のとき `configured` の別の値として案内を出す | — |
| `applyHooksAction` | `write: true` で `git config --local core.hooksPath .githooks` を 1 回打つ。`write: false` で git を起動しない | — | `git config` が 1 で終わると「書けなかった」の行を返す |
| `mainHooksPath` | 偽の git が `unset` に当たると、書いたことを出して 0 を返す | — | 偽の git が投げると「設定できなかった」の行を出して 0 を返す。git が無い（`status: null`）と理由の行を出して 0 を返す |

## package.json の prepare

満たす決定: 決定 2、受け入れ条件 3・10

分け方の理由: `prepare` は 1 行の起動だけを持ち、判定はすべて `hooks-path.ts` に置く。`npm ci` と引数なしの `npm install` が起動する（STD3）。

`scripts` に `"prepare": "node tools/checks/src/hooks-path.ts"` を足す。新設する関数は無い。`npm ci --ignore-scripts` では起動しないが、そのときは手元の検査が動かないだけで、最後の関門は Pull Request の検査のままである。

## 文書の更新

満たす決定: 決定 1〜8、受け入れ条件 1・5・11

分け方の理由: 確定仕様と運用の手順は、実装した後の振る舞いを書く文書で、コードを含まない。そのため、関数の表は無い。

| ファイル | 変える中身 |
| --- | --- |
| `docs/specifications/leak-check.md` | 「構成要素と責務」の表に、フックの起点・手元の検査の本体・フックの設定のスクリプトの 3 行を足す。「仕様」に「手元の検査（`staged-leak-scan.sh`）」の節を足し、入出力と、つなぐ先の扱いを書く。依存の向きの段落に、手元の検査の 1 本を足す |
| `docs/operations/ci-checks.md` | 「手元の検査に要る道具」に gitleaks（固定のバージョンと隣の `gitleaks.default.toml`）の行を足す。commit が止まったときの出力の読み方と、前からのフックを持つ人の手順を足す |
