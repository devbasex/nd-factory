---
covers:
  - ".gitleaks.toml"
  - ".githooks/pre-commit"
  - ".github/workflows/leak-check-secret.yml"
  - ".github/workflows/leak-check-push.yml"
  - "tools/checks/export-tree.sh"
  - "tools/checks/install-gitleaks.sh"
  - "tools/checks/leak-scan-secret.sh"
  - "tools/checks/staged-leak-scan.sh"
  - "tools/checks/gitleaks-default.toml"
  - "tools/checks/src/hooks-path.ts"
---
# 漏れの検査

秘密の値と、インフラの実際の値が、公開のリポジトリに入るのを止める。探す道具は gitleaks で、どの規則で・いつ探し、だれに見せるかをここで決める。gitleaks を 1 回打つときの探し方は [漏れの検査の 1 回の探し](leak-scan.md) が受け持つ。

## モジュールの構成

| まとまり | 場所 | 責務 |
| --- | --- | --- |
| 規則 | `.gitleaks.toml`・`tools/checks/gitleaks-default.toml` | 秘密の形と、アカウントの番号・ARN・端点などの形 |
| 秘密の規則での探し | `leak-scan-secret.sh`・`.github/workflows/leak-check-secret.yml`・`.github/workflows/leak-check-push.yml` | 実際の値の規則を足して探す。`leak-check-push.yml` は `main` への push ごとに動く（`main` への push では全体の `ci` を流さないので、`ci.yml` と別のワークフローにしてある） |
| 手元 | `.githooks/pre-commit`・`staged-leak-scan.sh`・`src/hooks-path.ts` | commit しようとする中身だけを探す |
| 道具 | `install-gitleaks.sh`・`export-tree.sh` | 版を固定し、配布元のチェックサムで確かめて入れる・木と履歴を取り出す |
| 呼び出しの見本 | [leak-check-caller.yml](../../operations/leak-check-caller.yml) | 非公開のリポジトリに写して使うワークフロー。探しが成功したときだけ、公開の head に成功のステータスを付ける |
| 起動の見本 | [leak-check-dispatch.yml](../../operations/leak-check-dispatch.yml) | 非公開のリポジトリに写して使うワークフロー。`main` 向けの Pull Request ごとに呼び出しのワークフローを起動する |

## いつ、どの規則で探すか

| いつ | 規則 | 結果が見える人 |
| --- | --- | --- |
| commit の前（手元） | 公開してよい規則 | 本人 |
| Pull Request | 公開してよい規則 | だれでも。必須の検査 |
| `main` への push | 実際の値の規則も足す。公開の場所で動く | だれでも。実際の値の当たりは件数だけ |

形で分からない値（運用する環境の名前など）は、実際の値そのものを規則にするしかない。その規則を公開のリポジトリに書くと、規則が漏れになる。だから規則は秘密として受け、Pull Request の作者の手が届かない所で使う。形だけでは環境の名前を見つけられず、実際の値だけでは知らない値を見つけられないので、両方で探す。

### 公開してよい形

token の規則には許可を持たせない。端点・置き場・ARN の許可は、名前の全体に当てる。`acme` や `example.com` を一部に含むだけの名前は、だれでも作れて実在しうるので通さない。

| 通す形 | 対象 |
| --- | --- |
| `amzn-s3-demo-` の後が小文字と数字だけの名前。`-` と `.` は、アクセスポイントの別名になりうるので許さない | S3 の置き場 |
| 置き換え記号（`<名前>`・`${名前}`）だけの名前 | 置き場の ARN と端点 |
| `EXAMPLE` と数字だけの名前 | CloudFront の端点 |
| `<prefix>-<environment>-login` か、`cognito` を含む名前 | ログインのドメイン |
| アカウントが `123456789012` で、資源の欄が置き換え記号か一覧にあるもの | ARN |
| 前に入った作り物の値と、それを足したコミットの組 | 当てた規則。新しいコミットでは当たる |

資源の ID の規則には許可を置かない。作り物のアカウントの並びを含む、実在の ID を通さないためである。

### テストの作り物の UUID の書き方

名前に `key`・`token`・`secret` を含む項目や定数へ、UUID の文字列を直に書かない。中立の名前の定数（例: `UUID_X`）へ移し、その定数を渡す。

| 書き方 | 結果 |
| --- | --- |
| `const KEY_X = "<UUID>"`・`{ lease_key: "<UUID>" }` | 当たる |
| `const UUID_X = "<UUID>"` と `{ lease_key: UUID_X }` | 当たらない |

既定の規則 `generic-api-key` は、こうした名前のそばにある乱数らしい文字列をキーと見なす。作り物かどうかは見分けない。UUID の形を許可に足せば当たりは消えるが、UUID の形をした本物のキーも見逃すので、検査は緩めずに書き方で避ける。

push した後に当たると、次の commit で直しても履歴の探しが落ち続け、履歴の書き換えと強制 push が要る。push の前に、[commit の時点の手元の検査](../../operations/ci-checks.md#commit-の時点の手元の検査) で当たりを確かめる。フックを通らなかった commit があるときは、Pull Request と同じ履歴の探しを手元で打つ。

```bash
range="$(git merge-base origin/main HEAD)..HEAD"
tools/checks/leak-scan.sh git tools/checks/gitleaks-default.toml --range "$range" --paths
tools/checks/leak-scan.sh git .gitleaks.toml --range "$range" --paths
```

## 非公開の検査の流れ

```mermaid
sequenceDiagram
    participant N as 起動する側
    participant P as 非公開のリポジトリ
    participant J as leak-check-secret.yml（固定の SHA）
    N->>P: Pull Request の番号・3 つの SHA・検査のコードの SHA・設定の世代
    P->>P: 世代が今の値と同じで、検査のコードの SHA が固定の SHA と同じかを確かめる
    P->>J: 固定の SHA で、入力と秘密を渡して呼ぶ
    J->>J: 取り込んだ参照と親が、入力の SHA と同じかを確かめる
    J->>J: マージ後の木と履歴を取り出し、秘密の規則を足して探す
    J-->>P: 成功か失敗
    P->>P: 成功なら、探した組と検査のコードを読み直す（秘密は受けない）
    P->>N: 成功のときだけ、head に成功のステータス leak-check-secret を付ける
```

起動する側は、非公開のリポジトリの起動のワークフロー（見本は [leak-check-dispatch.yml](../../operations/leak-check-dispatch.yml)）である。15 分ごとに、公開のリポジトリの開いた `main` 向けの Pull Request を読み、同じリポジトリのブランチから出たものの、まだ探していない head と世代の組ごとに起動する。持ち主が手で起動してもよい。

秘密を受けて動くのは、持ち主が承認して呼び出しのワークフローに固定したコミット（固定の SHA）の、ワークフローとスクリプトと設定だけである。Pull Request のコミットは読むだけで、動かさない。探すのはマージした後の木である。base と head を別々に探すと、合わせて初めて当たる値を見落とす。

世代は、秘密か呼び出しのワークフローを変えるたびに上げる番号で、`0` は切り替え中を表す。変える前の規則で得た結果を、後から使わせないためである。

### 固定の SHA

呼び出しのワークフローは、`leak-check-secret.yml` を `devbasex/nd-factory/.github/workflows/leak-check-secret.yml@<固定の SHA>` の形で、40 桁のコミットの SHA で呼ぶ。`@main` のような名前で呼ぶと、同じ名前のタグがブランチより優先されるので、公開のリポジトリに `main` という名前のタグを作れる人が、秘密を受けるワークフローを差し替えられる。結果を後から退けても、そのときには秘密はもう渡っている。SHA で呼べば、版は実行の前に決まる。

| 項目 | 決まり |
| --- | --- |
| 固定の SHA | 持ち主が下の「秘密を受けて動くコードと設定の一覧」を読んで承認した、`main` の上のコミット。呼び出しのワークフローの `uses:` の `@` の後と、世代の確かめのジョブの `PINNED_CODE_SHA` の 2 か所に同じ値で書く |
| 検査のコードのコミット（`code_sha`） | 起動する側が渡す。固定の SHA と同じでなければ、呼び出しのワークフローが秘密を渡す前に失敗する。再利用できるワークフローは `code_sha` のスクリプトと設定を動かすので、動かすコードも固定の SHA に限るためである |
| 照合 | 呼び出しのワークフローは、同じ実行の中で固定の SHA の `leak-check-secret.yml` を呼んで成功したときだけ報告する。手で起動した結果を確かめるときは、実行の `referenced_workflows` に、`path` が `devbasex/nd-factory/.github/workflows/leak-check-secret.yml@<code_sha>` の項目がちょうど 1 つあり、その `sha` が `code_sha` と同じ |
| CI の定義のテスト | 見本の `uses:` の `@` の後が 40 桁の SHA でなければ（`@main`・タグの名前・短い SHA）、`callerViolations` が `uses` の印で落とす。`PINNED_CODE_SHA` が `uses:` の SHA と違うか、`inputs.code_sha` と照合しなければ、`code-sha` の印で落とす |
| 起動の見本 | `CODE_SHA` に固定の SHA と同じ値を書く。違えば、CI の定義のテストの `dispatcherViolations` が `code-sha` の印で落とす |

検査のコード（一覧のファイル）を `main` で変えたら、変更の入った `main` の先頭を読んで承認し、世代を切り替えて、非公開のリポジトリの写しの固定の SHA をそのコミットに更新する。続けて、見本の 3 か所（呼び出しの見本の 2 か所と起動の見本の `CODE_SHA`）を同じ SHA にする Pull Request を出す。更新するまでは、固定の SHA から `main` の先頭までに一覧のファイルの変更があるので、報告のジョブは成功のステータスを付けない。手順は [運用の手順](../../operations/ci-checks.md#見本の写し直しと固定の-sha-の更新) にある。

### 木と履歴の取り出し

`export-tree.sh` は、Git に保存された中身をそのまま書き出し、別の手順で数え直して照らす。`git archive` は使わない。Pull Request の `.gitattributes` に従うので、作者が探す対象を変えられる。リンクは、リンク先の文字列を中身とするファイルとして書き、木の外を指させない。書いたファイルは実行できない。

履歴は、途中のコミットに現れたパスの名前と、ファイルの中身も取り出す。gitleaks はパッチの文字だけを読むので、名前だけにある値と、バイナリの中身を見落とすためである。中身は元のパスに置き、パスを条件にする規則を同じように効かせる。

## 手元の検査

`git commit` のときに、ステージした中身だけを Pull Request と同じ 2 つの規則で探す。秘密は受けない。ファイルの名前は出すが、当たった値は出さない。規則も、ステージした中身から読む。探すものと規則が、同じ commit のものになる。

これは早く気づくための補助で、最後の関門は Pull Request の検査である。`--no-verify`・フックを設定していない作業場所・フックを起動しない `merge` や `rebase` では飛ばされる。gitleaks の版の違いは警告に留める。起きるのは手元での当たり方の違いだけである。macOS で通るかは確かめていない。

### gitleaks が無いとき

Linux の x86_64 か aarch64（arm64）で `PATH` に gitleaks が無ければ、検査が固定の版を自動で入れ、そのまま探しに進む。新しいセッションのたびに手で入れる手間を無くすためである。入れる先は利用者のキャッシュ（`~/.cache/nd-factory/gitleaks/<資産>/<版>`。資産は `linux_x64` か `linux_arm64`）で、次の commit からは取得しない。キャッシュを CPU ごとに分けるのは、同じホームを CPU の違うコンテナで使っても、別の CPU の実行ファイルを使わないためである。arm64 も自動で入れるのは、nd-factory のフロントから始めるセッションのコンテナが、Apple Silicon などの arm64 の PC では arm64 で動くためである。セッションのイメージには含めない。nd-factory の開発だけが使う道具だからである。

取得した実行ファイルは、同じリリースのチェックサムのファイルの値と照合する。既定の設定は、配布元がチェックサムを出さないので、同じ版のタグから取るだけにする（[CI の道具とイメージの版](ci.md#道具とイメージの版)）。一時ディレクトリにそろえてから、版ごとのディレクトリへ改名する。同時に走る別の commit に、途中まで入れたものを使わせないためである。別の commit が先に入れ終えていれば、それを使う。

次のときは自動で入れない。

- **macOS**: 自動で入れるのは、Linux の x86_64 と arm64 の配布だけである。CI の `leak-check` は x86_64 の runner で動くので、x86_64 の資産を使う。手で入れる方法は [運用の手順](../../operations/ci-checks.md#commit-が止まったとき) にある
- **`PATH` に別の版がある**: 利用者が選んだものを、警告を出して使う

### 前から使っていた pre-commit とのつなぎ

前からあるフックは元の場所に置いたまま、こちらの起点が先に呼ぶ。整形などで中身を書き換えても、commit に入る最後の中身を探すためである。片方が落ちても両方を動かし、どちらかが落ちれば commit を止める。つなぐのは pre-commit だけで、ほかの種類のフックは動かなくなる。起点は、漏れの検査の前に、詳細設計書の `covers:` の検査（`tools/checks/src/staged-covers.ts`。決まりは [CI と手元の検査](ci.md#設計の決まりを縛る検査)）も起動し、落ちれば同じく commit を止める。

### フックの設定

`npm ci` が `hooks-path.ts` を起動し、`core.hooksPath` に相対パス `.githooks` を書く。相対なので、後から作った worktree でも自分の木のフックが動く。すでに別の値かフックがあれば、書かずに手順を案内する。書くと、利用者のフックが知らないうちに止まる。設定できなくても `npm ci` は失敗させない。フックを管理するライブラリは、既存の設定を上書きするか、手元ごとの導入が要るので使わない。

## 異常系

| 起きたこと | 扱い |
| --- | --- |
| 起動の後に push されたか、base が進んだ | 取り込んだ参照が入力の SHA と違うので、失敗にする |
| 取り出した木か履歴が元と食い違う | 失敗にする。パスを含みうる診断は出さない |
| 秘密の規則が空 | 失敗にする。規則なしで通ったことに気づけない |
| gitleaks が落ちた・時間が切れた | 失敗にする。見つからなかったのと区別する |
| 手元に gitleaks が無い Linux の x86_64 か aarch64 | [固定の版を自動で入れて](#gitleaks-が無いとき)検査する。取得か照合に失敗したか、キャッシュに中身の欠けたディレクトリが残っていれば、次の行と同じく止める |
| 自動で入れられずに gitleaks が無いか、使える Python（選び方は [漏れの検査の 1 回の探し](leak-scan.md#決めたことと理由)）が手元に無い | commit を止め、足りないものすべての入れ方を示す。探さずに通すと、検査があると思い込む |

## 決めたことと理由

- **履歴も探す**。次の commit で消しても、公開の履歴には残る。一度入った値は、取り替えるしかない
- **秘密の規則を、Pull Request の実行に渡さない**。だれでも出せる Pull Request のコードが、規則を読み出せてしまう
- **`main` へのマージの条件に、実際の値の探しを入れない**（2026-12-22）。値は push した時点で公開されるので、マージの前に止めても漏れは防げず、早く気づけるだけである。前は非公開のリポジトリの検査を条件にする設計だったが、15 分ごとの起動を待ち、最新の `main` の取り込みも求めるので、すべての Pull Request が `main` へ向くとマージが詰まる。commit の前の手元の検査と、秘密を使わない `leak-check`（必須）は残る
- **Pull Request の作者で扱いを分けない**。fork と Dependabot の Pull Request には秘密が渡らない。起動する側を 1 つにすれば、どれも同じ規則で探せる
- **当たりの中身をログに出さない**。検査のログも公開で、ログが漏れの場所になる。push の探しでは、実際の値の当たりの場所も出さない。公開のコードのどの行が実際の値かが分かる
- **push の探しの秘密を、`main` だけが使える環境に置く**。Pull Request がワークフローを書き換えても受け取れない
- **非公開の検査の呼ぶ先を SHA に固定する**。名前で呼ぶと、同じ名前のタグで秘密を受けるワークフローを差し替えられ、実行の後の照合では秘密が渡るのを止められない。代わりに検査のコードを `main` で変えるたびに写しの SHA の更新が要るが、世代の切り替えと同じ手順で行う。採らなかった案: `@main` のまま `main` という名前のタグの作成を持ち主が見張る（見落とすと秘密が渡る）
- **CI の定義をテストで縛る**。起動の条件・秘密を読む手順・使ってよいコマンドを一覧で持ち、外れたら落とす。ワークフローの 1 行の変更で、秘密が外へ出る道ができる
- **既定の規則を写して固定する**。道具の更新で規則が黙って減ることを防ぎ、変わった分を差分で読める
- **例に使ってよい値を限る**。例だけを通す決まりにすれば、実際の値に似た例と本物を見分けなくて済む
- **手元でも止める**。push した後に見つかると、値の取り替えが要る。commit の前なら、書き直すだけで済む。途中のコミットに残ると、履歴を書き直して強制 push しないと外れない

### 残る経路

仕組みでは止められず、持ち主が見張る。見る所は [運用の手順](../../operations/ci-checks.md) にある。

- `main` へマージできる人と、ルールセットを外せる人は、ワークフローかスクリプトを書き換えて秘密を読める
- 非公開のリポジトリに書ける人も、秘密を読める
- 実際の値を含む変更は、`main` へのマージの前に止まらない。`main` への push の後の `leak-check-push` で見つけ、成功していないコミットはリリースしない

## 秘密を受けて動くコードと設定の一覧

非公開の検査の結果は、次のファイルで決まる。これを変える Pull Request は、変える前の規則での検査だけでは足りない。足すときは、この一覧にも足す。

| 対象 | 当たり方 |
| --- | --- |
| `.github/workflows/leak-check-secret.yml` | パスが同じ |
| `tools/checks/export-tree.sh`・`leak-scan-secret.sh`・`leak-scan.sh`・`install-gitleaks.sh` | パスが同じ |
| `tools/checks/leak_scan/` | この下のすべて。これから足すものも当たる |
| `.gitleaks.toml`・`tools/checks/gitleaks-default.toml` | パスが同じ |

## 使わなくなった非公開の検査

`main` 宛ての Pull Request を非公開のリポジトリで探す検査（`leak-check-secret.yml`・起動と呼び出しの見本・ステータス `leak-check-secret`・検査用の GitHub App）は、`main` を唯一の幹にしたとき（[#1914](https://github.com/devbasex/nd-factory/issues/1914)）に起動を止めた。`main` のルールセットは、このステータスを必須にしない。上の呼び出しの流れと固定の SHA の章、この検査のコードと見本は、切り替えの後の Pull Request でまとめて消す。
